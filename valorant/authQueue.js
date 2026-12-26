import {redeem2FACode, redeemCookies, redeemRedirectUrl, redeemUsernamePassword} from "./auth.js";
import config from "../misc/config.js";
import {wait} from "../misc/util.js";
import {
    mqGetAuthQueueItemStatus,
    mqLogin2fa,
    mqLoginCookies,
    mqLoginRedirect,
    mqLoginUsernamePass, mqNullOperation,
    useMultiqueue
} from "../misc/multiqueue.js";

export const Operations = {
    USERNAME_PASSWORD: "up",
    MFA: "mf",
    COOKIES: "ck",
    REDIRECT_URL: "ru",
    NULL: "00"
}

const queue = [];
const queueResults = [];
let queueCounter = 1;
let processingCount = 0;

let authQueueInterval;
let lastQueueProcess = 0; // timestamp

export const MAX_AUTH_QUEUE_WAIT = 10 * 60 * 1000; // give up after 10 min — Discord interaction tokens die at 15 anyway
export const queueTimedOut = () => ({success: false, timedOut: true});

// pure queue polling (no Discord dependencies) — used by auth flows and the web portal
export const waitForAuthQueueResponse = async (queueResponse, pollRate=300) => {
    if(!queueResponse.inQueue) return queueResponse;
    const deadline = Date.now() + MAX_AUTH_QUEUE_WAIT;
    while(Date.now() < deadline) {
        let response = await getAuthQueueItemStatus(queueResponse.c);
        if(response.processed) return response.result;
        await wait(pollRate);
    }
    console.error("Timed out waiting for the auth queue!");
    return queueTimedOut();
}

export const startAuthQueue = () => {
    clearInterval(authQueueInterval);
    if(config.useLoginQueue) authQueueInterval = setInterval(processAuthQueue, config.loginQueueInterval);
}

export const queueUsernamePasswordLogin = async (id, username, password, refreshPuuid = null) => {
    if(!config.useLoginQueue) return await redeemUsernamePassword(id, username, password, refreshPuuid);
    if(useMultiqueue()) return await mqLoginUsernamePass(id, username, password, refreshPuuid);

    const c = queueCounter++;
    queue.push({
        operation: Operations.USERNAME_PASSWORD,
        c, id, refreshPuuid, username, password,
    });
    console.log(`Added Username+Password login to auth queue for user ${id} (c=${c})`);

    if(processingCount === 0) await processAuthQueue();
    return {inQueue: true, c};
}

export const queue2FACodeRedeem = async (id, code) => {
    if(!config.useLoginQueue) return await redeem2FACode(id, code);
    if(useMultiqueue()) return {inQueue: false, ...await mqLogin2fa(id, code)};

    const c = queueCounter++;
    queue.push({ // should 2FA redeems be given priority?
        operation: Operations.MFA,
        c, id, code
    });
    console.log(`Added 2fa code redeem to auth queue for user ${id} (c=${c})`);

    if(processingCount === 0) await processAuthQueue();
    return {inQueue: true, c};
}

export const queueCookiesLogin = async (id, cookies, refreshPuuid = null) => {
    if(!config.useLoginQueue) return await redeemCookies(id, cookies, refreshPuuid);
    if(useMultiqueue()) return {inQueue: false, ...await mqLoginCookies(id, cookies, refreshPuuid)};

    const c = queueCounter++;
    queue.push({
        operation: Operations.COOKIES,
        c, id, refreshPuuid, cookies
    });
    console.log(`Added cookie login to auth queue for user ${id} (c=${c})`);

    if(processingCount === 0) await processAuthQueue();
    return {inQueue: true, c};
}

export const queueRedirectUrlLogin = async (id, redirectUrl) => {
    if(!config.useLoginQueue) return await redeemRedirectUrl(id, redirectUrl);
    if(useMultiqueue()) return {inQueue: false, ...await mqLoginRedirect(id, redirectUrl)};

    const c = queueCounter++;
    queue.push({
        operation: Operations.REDIRECT_URL,
        c, id, redirectUrl
    });
    console.log(`Added redirect URL login to auth queue for user ${id} (c=${c})`);

    if(processingCount === 0) await processAuthQueue();
    return {inQueue: true, c};
}

export const queueNullOperation = async (timeout) => {  // used for stress-testing the auth queue
    if(!config.useLoginQueue) {
        await wait(timeout);
        return {success: true};
    }
    if(useMultiqueue()) return {inQueue: false, ...await mqNullOperation(timeout)}

    const c = queueCounter++;
    queue.push({
        operation: Operations.NULL,
        c, timeout
    });
    console.log(`Added null operation to auth queue with timeout ${timeout} (c=${c})`);

    if(processingCount === 0) await processAuthQueue();
    return {inQueue: true, c};
}

export const processAuthQueue = async () => {
    lastQueueProcess = Date.now();
    if(!config.useLoginQueue || !queue.length) return;
    if(useMultiqueue()) return;
    // never run two logins concurrently — the interval fires every few seconds and
    // Riot logins often take longer than that, which is exactly the storm the queue prevents
    if(processingCount > 0) return;

    const item = queue.shift();
    console.log(`Processing auth queue item "${item.operation}" for ${item.id} (c=${item.c}, left=${queue.length})`);
    processingCount++;

    let result;
    try {
        switch (item.operation) {
            case Operations.USERNAME_PASSWORD:
                result = await redeemUsernamePassword(item.id, item.username, item.password, item.refreshPuuid);
                break;
            case Operations.MFA:
                result = await redeem2FACode(item.id, item.code);
                break;
            case Operations.COOKIES:
                result = await redeemCookies(item.id, item.cookies, item.refreshPuuid);
                break;
            case Operations.REDIRECT_URL:
                result = await redeemRedirectUrl(item.id, item.redirectUrl);
                break;
            case Operations.NULL:
                await wait(item.timeout);
                result = {success: true};
                break;
        }
    } catch(e) {
        result = {success: false, error: "queue_failed", timedOut: e?.code === "ETIMEDOUT"};
    }

    queueResults.push({
        c: item.c,
        result
    });

    console.log(`Finished processing auth queue item "${item.operation}" for ${item.id} (c=${item.c})`);
    processingCount--;

    // keep draining the queue without waiting for the next interval tick
    if(queue.length) processAuthQueue().catch(() => {});
}

export const getAuthQueueItemStatus = async (c) => {
    if(useMultiqueue()) return await mqGetAuthQueueItemStatus(c);

    // check if in queue
    let item = queue.find(i => i.c === c);
    if(item) return {processed: false, ...remainingAndEstimatedTimestamp(c)};

    // check if currenty processing
    const index = queueResults.findIndex(i => i.c === c);
    if(index === -1) return {processed: false, remaining: 0};

    // get result
    item = queueResults[index];
    queueResults.splice(index, 1);
    return {processed: true, result: item.result};
}

const remainingAndEstimatedTimestamp = (c) => {
    const remaining = c - queue[0].c;
    let timestamp = lastQueueProcess + ((remaining + 1) * config.loginQueueInterval);

    // UX: if the timestamp is late, even by half a second, the user gets impatient.
    // on the other hand, if it happens early, the user is happy.
    timestamp += 2000;
    timestamp = Math.round(timestamp / 1000);

    return {remaining, timestamp};
}
