import test from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import {EventEmitter} from "node:events";
import {Readable} from "node:stream";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import config from "../misc/config.js";
import {getUser} from "../valorant/auth.js";
import {getOffers} from "../valorant/shop.js";
import {renderOffers} from "../discord/embed.js";

test("shop prompts for /login when Riot redirects without a token", async t => {
    const cwd = process.cwd();
    const dir = mkdtempSync(join(tmpdir(), "shop-session-"));
    t.after(() => {
        process.chdir(cwd);
        rmSync(dir, {recursive: true, force: true});
    });
    process.chdir(dir);
    mkdirSync("data/users", {recursive: true});
    const id = "test";
    const auth = {rso: "test.eyJleHAiOjB9.test", cookies: {dummy: "test"}};
    writeFileSync("data/users/test.json", JSON.stringify({
        currentAccount: 1, accounts: [{id, puuid: "test", auth}]
    }));

    t.mock.method(https, "request", (url, options, callback) => {
        const req = new EventEmitter();
        req.setTimeout = () => {};
        req.end = () => callback(Object.assign(Readable.from([]), {
            statusCode: 303,
            headers: {location: "/redirect#error=login_required", "set-cookie": []}
        }));
        return req;
    });

    const originalQueue = config.useLoginQueue;
    t.after(() => { config.useLoginQueue = originalQueue; });
    for(const queued of [false, true]) {
        config.useLoginQueue = queued;
        const offers = await getOffers(id);
        const message = await renderOffers(offers, {user: {id}}, getUser(id));
        assert.match(message.embeds[0].description, /\/login/);
        assert.doesNotMatch(message.embeds[0].description, /undefined/);
        assert.equal(message.ephemeral, true);
        assert.deepEqual(getUser(id).auth, auth);
        assert.equal(getUser(id).authFailures, 0);
    }
});
