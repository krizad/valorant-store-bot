import test, {afterEach, beforeEach} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {EventEmitter} from "node:events";
import {Readable} from "node:stream";
import https from "node:https";
import config from "../misc/config.js";
import {getUser, refreshToken} from "../valorant/auth.js";
import {getBalance, getOffers} from "../valorant/shop.js";
import {addUser, deleteUser, readUserJson, saveUserJson} from "../valorant/accountSwitcher.js";
import {dbGetShopCache, dbSaveShopCache, closeDatabase} from "../services/database.js";
import {handleCommandInteraction} from "../discord/interactions/slashCommands.js";
import {handleButtonInteraction} from "../discord/interactions/buttons.js";
import {handleError} from "../discord/interactions/handleError.js";
import {checkAlerts, getAlertOffers} from "../discord/alerts.js";
import {renderOffers} from "../discord/embed.js";
import {checks, failureKind} from "../misc/operationStatus.js";

const cwd = process.cwd();
const id = "123";
let dir;
beforeEach(() => {
    dir = fs.mkdtempSync(join(tmpdir(), "bot-accounts-"));
    process.chdir(dir);
    fs.mkdirSync("data/shopCache", {recursive: true});
    Object.assign(config, {databaseType:"json", useLoginQueue:false, authFailureStrikes:2, delayBetweenAlerts:0});
});
afterEach(() => {
    closeDatabase();
    process.chdir(cwd);
    fs.rmSync(dir, {recursive:true, force:true});
});

const token = (sub, exp = 0) => "dummy." + Buffer.from(JSON.stringify({sub,exp})).toString("base64url") + ".test";
function seed(names = ["A","B","C"], settings = {}) {
    saveUserJson(id, {
        currentAccount: Math.min(2, names.length), settings,
        accounts: names.map(puuid => ({
            id, puuid, username: puuid + "#test", region:"ap",
            auth:{rso:token(puuid), ent:"dummy", cookies:{dummy:"test"}},
            alerts:[{uuid:"example", channel_id:"321"}]
        }))
    });
}
function interaction(commandName, account, key="100") {
    return {
        id:key, user:{id, tag:"test"}, commandName,
        options:{get:()=>account ? {value:account} : null},
        async deferReply() {},
        async followUp(payload) { this.response = payload; },
        async reply(payload) { this.response = payload; },
        async update(payload) { this.response = payload; }
    };
}
async function command(name, account) {
    const request = interaction(name, account);
    await handleCommandInteraction(request, getUser(id));
    assert.equal(request.response.ephemeral, true);
    return request.response;
}
function mockHTTP(t, respond) {
    return t.mock.method(https, "request", (url, options, callback) => {
        const req = new EventEmitter();
        req.setTimeout = req.write = () => {};
        req.end = () => {
            const {statusCode, headers = {}, body = {}} = respond(url);
            callback(Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {statusCode, headers}));
        };
        return req;
    });
}

for (const engine of ["json", "sqlite"]) {
    test(engine + " logout keeps all accounts and alerts, skips cached offers and rejects stale refresh", async () => {
        config.databaseType = engine;
        seed();
        const old = getUser(id);
        await command("logout");
        assert.equal(readUserJson(id).accounts.length, 3);
        assert.equal(getUser(id).auth, null);
        assert.deepEqual(getUser(id).alerts, old.alerts);
        assert.ok(getUser(id,1).auth);
        assert.equal(addUser(old, old.puuid), false);
        assert.equal((await getOffers(id)).sessionExpired, true);
        await command("logout", "1");
        assert.equal(getUser(id,1).auth, null);
        assert.ok(getUser(id,3).auth);
        assert.equal(getUser(id).puuid,"B");
    });

    test(engine + " forget removes only the selected cache and preserves selection by identity", async () => {
        config.databaseType = engine;
        seed();
        for (const name of ["A","B"]) {
            if (engine === "sqlite") dbSaveShopCache(name, {}, Date.now()/1000 + 3600);
            else fs.writeFileSync("data/shopCache/"+name+".json","{}");
        }
        const cached = name => engine === "sqlite" ? !!dbGetShopCache(name) : fs.existsSync("data/shopCache/"+name+".json");
        await command("forget","1bad");
        assert.equal(readUserJson(id).accounts.length,3);
        await command("forget","1");
        assert.equal(getUser(id).puuid,"B");
        assert.equal(cached("A"),false);
        assert.equal(cached("B"),true);
        deleteUser(id,2);
        deleteUser(id,1);
        assert.equal(readUserJson(id),null);
        assert.equal(cached("B"),false);
    });
}

test("forget all needs an unexpired owner confirmation for the same accounts", async t => {
    seed();
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const click = async (action, owner=id) => {
        const button = {...interaction(), user:{id:owner}, customId:"forget-all/"+action+"/100"};
        await handleButtonInteraction(button);
        return button.response;
    };
    const prompt = await command("forget");
    assert.equal(prompt.components[0].components.length,2);
    await click("confirm","999");
    assert.equal(readUserJson(id).accounts.length,3);
    await click("cancel");
    await click("confirm");
    assert.ok(readUserJson(id));
    await command("forget");
    now += 61_000;
    await click("confirm");
    assert.ok(readUserJson(id));
    await command("forget");
    deleteUser(id,1);
    await click("confirm");
    assert.equal(readUserJson(id).accounts.length,2);
    await command("forget");
    await click("confirm");
    assert.equal(readUserJson(id),null);
});

test("successful refresh of A keeps B selected with and without the queue", async t => {
    mockHTTP(t, url => url.includes("/userinfo") ?
        {statusCode:200, body:{acct:{game_name:"updated", tag_line:"test"}}} :
        {statusCode:303, headers:{location:"#access_token="+token("A", 4000000000), "set-cookie":[]}});
    for (const queued of [false,true]) {
        seed();
        config.useLoginQueue = queued;
        assert.equal((await refreshToken(id,1)).success,true);
        assert.equal(getUser(id,1).username,"updated#test");
        assert.equal(getUser(id).puuid,"B");
        assert.equal(getUser(id,1).alerts.length,1);
    }
});

test("503 during alerts keeps sessions and allows the following account to run", async t => {
    seed(["A","B"]);
    const mock = mockHTTP(t, () => ({statusCode:503}));
    const last = checks.alerts.lastSuccessAt;
    await checkAlerts();
    assert.equal(mock.mock.callCount(),2);
    for (const user of readUserJson(id).accounts) {
        assert.ok(user.auth);
        assert.equal(user.authFailures ?? 0,0);
    }
    assert.equal(checks.alerts.status,"partial_failure");
    assert.equal(checks.alerts.lastSuccessAt,last);
    assert.equal(checks.shop.status,"api_error");
    await command("logout","1");
    await command("logout","2");
    await checkAlerts();
    assert.equal(mock.mock.callCount(),2);
    assert.equal(checks.alerts.status,"ok");
    assert.ok(checks.alerts.lastSuccessAt);
});

test("wallet BAD_CLAIMS clears only the invalid session", async t => {
    seed();
    const data = readUserJson(id);
    data.accounts[1].auth.rso = token("B",4000000000);
    saveUserJson(id,data);
    mockHTTP(t,()=>({statusCode:400,body:{httpStatus:400,errorCode:"BAD_CLAIMS"}}));
    assert.equal((await getBalance(id)).sessionExpired,true);
    assert.equal(getUser(id).auth,null);
    assert.equal(getUser(id).alerts.length,1);
    assert.equal(readUserJson(id).accounts.length,3);
});

test("rate limit retries are bounded and timeouts are not login failures", async () => {
    let calls = 0;
    const result = await getAlertOffers(async () => {
        calls++;
        return {rateLimit:Date.now()+1000};
    },async () => {});
    assert.equal(calls,4);
    assert.equal(failureKind(result),"rate_limit");
    const timeout = await getAlertOffers(async () => ({timedOut:true}),assert.fail);
    assert.equal(failureKind(timeout),"timeout");
    assert.equal(failureKind(await getAlertOffers(async () => ({rateLimit:"cloudflare"}),assert.fail)), "rate_limit");
});

test("account name respects visibility and other users' shop privacy", async () => {
    for (const hideIgn of [false,true]) {
        seed(["A","B"],{hideIgn});
        const render = async target => (await renderOffers({missingToken:true},interaction(),getUser(id),null,target)).embeds[0].description;
        assert.equal((await render(id)).includes("B#test"),!hideIgn);
        assert.equal((await render("999")).includes("B#test"),false);
    }
});

test("raw error data stays out of replies and logs, all translated shops mention /login", async t => {
    const log = t.mock.method(console,"warn",()=>{});
    for (const error of ["private sample",new Error("private sample"),null,{}]) {
        const request = interaction();
        await handleError(error,request);
        assert.doesNotMatch(request.response.embeds[0].description,/undefined|private sample/);
    }
    assert.doesNotMatch(JSON.stringify(log.mock.calls.map(call=>call.arguments)),/private sample/);
    for (const file of fs.readdirSync(join(cwd,"languages")).filter(name=>name.endsWith(".json"))) {
        const {error} = JSON.parse(fs.readFileSync(join(cwd,"languages",file),"utf8"));
        for (const key of ["AUTH_ERROR_SHOP","AUTH_ERROR_SHOP_OTHER"]) {
            if (error?.[key]) assert.match(error[key],/\/login/,file);
        }
    }
});

test("at capacity, signing back in resumes alerts without adding another account", async t => {
    seed(["A"]);
    config.maxAccountsPerUser = 1;
    t.after(() => { delete config.maxAccountsPerUser; });
    await command("logout");
    let sub = "A";
    mockHTTP(t, url => {
        if (url.includes("/userinfo")) return {statusCode:200, body:{acct:{game_name:sub,tag_line:"test"}}};
        if (url.includes("entitlements")) return {statusCode:200, body:{entitlements_token:"dummy"}};
        if (url.includes("riot-geo")) return {statusCode:200, body:{affinities:{live:"ap"}}};
        return {statusCode:303,headers:{location:"#access_token="+token(sub,4000000000),"set-cookie":[]}};
    });
    await command("login","dummy");
    assert.ok(getUser(id).auth);
    assert.equal(getUser(id).alerts.length,1);
    sub = "B";
    const denied = await command("login","dummy");
    assert.match(denied.embeds[0].description,/maximum/);
    assert.equal(readUserJson(id).accounts.length,1);
    assert.equal(getUser(id).puuid,"A");
});

test("expired-session alerts name the affected account once per channel and respect hideIgn", async t => {
    const {client} = await import("../discord/bot.js");
    const messages = [];
    t.mock.method(client.channels,"fetch", async () => ({send:async payload => messages.push(payload)}));
    mockHTTP(t,()=>({statusCode:303,headers:{location:"/login"}}));
    for (const hideIgn of [true,false]) {
        seed(["A","B"], {hideIgn, dailyShop:"321"});
        await command("logout","1");
        await checkAlerts();
        assert.equal(messages.length,1);
        const text = messages.pop().embeds[0].description;
        assert.match(text,/\/login/);
        assert.equal(text.includes("B#test"), !hideIgn);
        assert.equal(getUser(id,2).auth,null);
        assert.equal(getUser(id,2).alerts.length,1);
    }
});

test("logger redacts sensitive fields from structured data and URLs", async () => {
    const {sanitizeLog} = await import("../misc/logger.js");
    const marker = "PRIVATE_FIXTURE";
    const input = JSON.stringify({auth:{rso:marker, idt:marker, ent:marker, cookies:{ssid:marker}},password:marker});
    for (const value of [input, "?token="+marker, "#access_token="+marker+"&id_token="+marker, "Bearer "+marker, "ssid="+marker]) {
        assert.equal(sanitizeLog(value).includes(marker),false);
    }
});

test("an alert scan preserves the last success time after a timeout", async t => {
    seed(["A"]);
    const {saveUser} = await import("../valorant/accountSwitcher.js");
    const old = getUser(id);
    await command("logout");
    saveUser(old);
    assert.equal(getUser(id).auth,null);
    await checkAlerts();
    const last = checks.alerts.lastSuccessAt;
    seed(["A"]);
    t.mock.method(https, "request", () => {
        const req = new EventEmitter();
        req.setTimeout = () => {};
        req.end = () => req.emit("error",Object.assign(new Error("mock timeout"),{code:"ETIMEDOUT"}));
        return req;
    });
    config.useLoginQueue = true;
    await checkAlerts();
    assert.equal(checks.shop.status,"timeout");
    assert.equal(checks.alerts.lastSuccessAt,last);
    assert.equal(checks.alerts.status,"partial_failure");
    assert.ok(getUser(id).auth);
    deleteUser(id,1);
    saveUser(old);
    assert.equal(readUserJson(id),null);
});
