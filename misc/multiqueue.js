// multiqueue is the name of the system that handles shard 0 processing everything

import {sendShardMessage} from "./shardMessage.js";
import {client} from "../discord/bot.js";
import {getShop} from "../valorant/shop.js";
import {
    getAuthQueueItemStatus,
    queue2FACodeRedeem,
    queueCookiesLogin, queueNullOperation,
    queueRedirectUrlLogin, queueUsernamePasswordLogin
} from "../valorant/authQueue.js";
import config from "./config.js";

export const useMultiqueue = () => config.useMultiqueue && client.shard && client.shard.ids[0] !== 0;

let mqMessageId = 0;
const callbacks = {};
const setCallback = (mqid, callback) => callbacks[parseInt(mqid)] = callback;

export const sendMQRequest = async (type, params={}, callback=()=>{}) => {
    const message = {
        type: "mqrequest",
        mqid: `${client.shard.ids[0]}:${++mqMessageId}`,
        mqtype: type,
        params
    }

    setCallback(mqMessageId, callback);
    await sendShardMessage(message);
}

export const sendMQResponse = async (mqid, params={}) => {
    const message = {
        type: "mqresponse",
        mqid,
        params
    }

    await sendShardMessage(message);
}

export const handleMQRequest = async (message) => {
    if(!client.shard.ids.includes(0)) return;

    await mqProcessRequest(message);
}

export const handleMQResponse = async (message) => {
    const [shardId, mqid] = message.mqid.split(":");

    // check the response is intended for this shard
    if(!client.shard.ids.includes(parseInt(shardId))) return;

    // check we have a callback registered
    if(!callbacks[mqid]) return console.error(`No callback registered for MQ response ${message.mqid}!`);

    // do the thing
    callbacks[mqid](message);
    delete callbacks[mqid];
}


// =====================

const MQ_REQUEST_TIMEOUT = 60 * 1000; // don't let a dead shard hang the requester forever

const mqSendMessage  = async (type, params={}) => {
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            reject(Object.assign(new Error("Multiqueue request timed out"), {code: "ETIMEDOUT"}));
        }, MQ_REQUEST_TIMEOUT);

        sendMQRequest(type, params, (message) => {
            clearTimeout(timeout);
            if(message.error) reject(message.error);
            else resolve(message.params);
        }).catch((e) => {
            clearTimeout(timeout);
            reject(e);
        });
    });
}

export const mqGetShop = async (id, account=null) => await mqSendMessage("getShop", {id, account});
export const mqLoginUsernamePass = async (id, username, password, refreshPuuid) => await mqSendMessage("loginUsernamePass", {id, username, password, refreshPuuid});
export const mqLogin2fa = async (id, code) => await mqSendMessage("login2fa", {id, code});
export const mqLoginCookies = async (id, cookies, refreshPuuid) => await mqSendMessage("loginCookies", {id, cookies, refreshPuuid});
export const mqLoginRedirect = async (id, redirectUrl) => await mqSendMessage("loginRedirect", {id, redirectUrl});
export const mqNullOperation = async (timeout) => await mqSendMessage("nullOperation", {timeout});
export const mqGetAuthQueueItemStatus = async (c) => await mqSendMessage("getAuthQueueItemStatus", {c});


const mqProcessRequest = async ({mqid, mqtype, params}) => {
    console.log("Processing MQ request", mqid, mqtype);

    let response;
    try {
        switch(mqtype) {
            case "getShop": {
                const {id, account} = params;
                response = await getShop(id, account);
                break;
            }

            case "loginUsernamePass": {
                const {id, username, password, refreshPuuid} = params;
                response = await queueUsernamePasswordLogin(id, username, password, refreshPuuid);
                break;
            }

            case "login2fa": {
                const {id, code} = params;
                response = await queue2FACodeRedeem(id, code);
                break;
            }

            case "loginCookies": {
                const {id, cookies, refreshPuuid} = params;
                response = await queueCookiesLogin(id, cookies, refreshPuuid);
                break;
            }

            case "loginRedirect": {
                const {id, redirectUrl} = params;
                response = await queueRedirectUrlLogin(id, redirectUrl);
                break;
            }

            case "nullOperation": {
                const {timeout} = params;
                response = await queueNullOperation(timeout);
                break;
            }

            case "getAuthQueueItemStatus": {
                const {c} = params;
                response = await getAuthQueueItemStatus(c);
                break;
            }

            default:
                response = { error: `Unknown MQ request type "${mqtype}"` };
        }
    } catch (e) {
        // always respond, otherwise the requesting shard hangs forever and the callback leaks
        console.error(`Error processing MQ request ${mqid} (${mqtype})!`);
        response = { success: false, error: "queue_failed" };
    }

    await sendMQResponse(mqid, response);
}
