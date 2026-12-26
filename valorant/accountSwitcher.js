import fs from "fs";
import {ensureUsersFolder, removeDupeAlerts} from "../misc/util.js";
import {defaultSettings} from "../misc/settings.js";
import {isSqliteEnabled, dbReadUser, dbSaveUser, dbDeleteUser, dbDeleteShopCache} from "../services/database.js";

/** JSON format:
 * {
 *     accounts: [User objects],
 *     currentAccount: currently selected account, 1 for first account,
 *     settings: dictionary
 * }
 */

export const readUserJson = (id) => {
    if (isSqliteEnabled()) {
        return dbReadUser(id);
    }
    try {
        return JSON.parse(fs.readFileSync("data/users/" + id + ".json", "utf-8"));
    } catch(e) {
        return null;
    }
}

export const getUserJson = (id, account=null) => {
    const user = readUserJson(id);
    if(!user) return null;

    if(!user.accounts) {
        const userJson =  {
            accounts: [user],
            currentAccount: 1,
            settings: defaultSettings
        }
        saveUserJson(id, userJson);
        return userJson.accounts[(account || 1) - 1];
    }

    account = account || user.currentAccount || 1;
    if(account > user.accounts.length) account = 1;
    return user.accounts[account - 1];
}

export const saveUserJson = (id, json) => {
    if (isSqliteEnabled()) {
        dbSaveUser(id, json);
        return;
    }
    ensureUsersFolder();
    fs.writeFileSync("data/users/" + id + ".json", JSON.stringify(json, null, 2));
}

// Metadata updates can arrive after a logout or deletion. Only login may create
// an account or replace credentials. Never fall back to the currently selected user.
export const saveUser = (user, account = null) => {
    const data = readUserJson(user.id);
    if (!data) return;
    const index = account == null ? data.accounts.findIndex(a => a.puuid === user.puuid) : account - 1;
    const current = data.accounts[index];
    if (!current || current.puuid !== user.puuid) return;
    data.accounts[index] = {...user, auth: current.auth};
    saveUserJson(user.id, data);
};

export const addUser = (user, refreshPuuid = null) => {
    const userJson = readUserJson(user.id);
    // A queued refresh must not select, recreate or sign in a different account.
    if (refreshPuuid) {
        const existing = userJson?.accounts.find(a => a.puuid === refreshPuuid);
        if (!existing?.auth || user.puuid !== refreshPuuid) return false;
        Object.assign(existing, {
            auth: user.auth, username: user.username, region: user.region,
            lastFetchedData: user.lastFetchedData, authFailures: 0
        });
        saveUserJson(user.id, userJson);
        return true;
    }
    if(userJson) {
        // check for duplicate accounts
        let foundDuplicate = false;
        for(let i = 0; i < userJson.accounts.length; i++) {
            if(userJson.accounts[i].puuid === user.puuid) {
                const oldUser = userJson.accounts[i];

                // merge the accounts
                userJson.accounts[i] = user;
                userJson.currentAccount = i + 1;

                // copy over data from old account
                user.alerts = removeDupeAlerts((oldUser.alerts || []).concat(userJson.accounts[i].alerts || []));
                user.lastFetchedData = oldUser.lastFetchedData;
                user.lastNoticeSeen = oldUser.lastNoticeSeen;
                user.lastSawEasterEgg = oldUser.lastSawEasterEgg;

                foundDuplicate = true;
            }
        }

        if(!foundDuplicate) {
            userJson.accounts.push(user);
            userJson.currentAccount = userJson.accounts.length;
        }

        saveUserJson(user.id, userJson);
    } else {
        const objectToWrite = {
            accounts: [user],
            currentAccount: 1,
            settings: defaultSettings
        }
        saveUserJson(user.id, objectToWrite);
    }
}

function clearShopCache(puuid) {
    if (!puuid) return;
    if (isSqliteEnabled()) dbDeleteShopCache(puuid);
    else fs.rmSync(`data/shopCache/${puuid}.json`, {force: true});
}

export const logoutUser = (id, accountNumber) => {
    const data = readUserJson(id);
    const user = data?.accounts[accountNumber - 1];
    if (!user) return;
    user.auth = null;
    user.authFailures = 0;
    clearShopCache(user.puuid);
    saveUserJson(id, data);
    return user.username;
};

export const deleteUser = (id, accountNumber) => {
    const data = readUserJson(id);
    if (!data) return;
    const index = (accountNumber ?? data.currentAccount) - 1;
    const removed = data.accounts[index];
    if (!removed) return;
    if (data.accounts.length === 1) {
        deleteWholeUser(id);
    } else {
        clearShopCache(removed.puuid);
        data.accounts.splice(index, 1);
        if (index + 1 < data.currentAccount) data.currentAccount--;
        data.currentAccount = Math.min(data.currentAccount, data.accounts.length);
        saveUserJson(id, data);
    }
    return removed.username;
};

export const deleteWholeUser = (id) => {
    const data = readUserJson(id);
    for (const account of data?.accounts ?? []) clearShopCache(account.puuid);
    if (isSqliteEnabled()) dbDeleteUser(id);
    else fs.rmSync(`data/users/${id}.json`, {force: true});
};

export const getNumberOfAccounts = (id) => {
    const user = readUserJson(id);
    if(!user) return 0;
    return user.accounts.length;
}

export const switchAccount = (id, accountNumber) => {
    const userJson = readUserJson(id);
    if(!userJson) return;

    // never persist an out-of-range index, it would corrupt the user's data
    if(!Number.isInteger(accountNumber) || accountNumber < 1 || accountNumber > userJson.accounts.length) return;

    userJson.currentAccount = accountNumber;
    saveUserJson(id, userJson);
    return userJson.accounts[accountNumber - 1];
}

export const getAccountWithPuuid = (id, puuid) => {
    const userJson = readUserJson(id);
    if(!userJson) return null;
    return userJson.accounts.find(a => a.puuid === puuid);
}

export const findTargetAccountIndex = (id, query) => {
    const userJson = readUserJson(id);
    if(!userJson) return null;

    let index = userJson.accounts.findIndex(a => a.username === query || a.puuid === query);
    if(index !== -1) return index + 1;

    const parsed = /^\d+$/.test(query) ? Number(query) : NaN;
    // only accept indexes that actually exist, otherwise /logout & /account could delete or
    // switch to the wrong account (negative indexes splice from the end of the array!)
    if(Number.isInteger(parsed) && parsed >= 1 && parsed <= userJson.accounts.length) return parsed;

    return null;
}

export const removeDupeAccounts = (id, json=readUserJson(id)) => {
    if(!json || !json.accounts) return;
    const accounts = json.accounts;
    const newAccounts = [];
    for(let i = 0; i < accounts.length; i++) {
        const existingAccount = newAccounts.find(a => a.puuid === accounts[i].puuid);
        if(!existingAccount) newAccounts.push(accounts[i]);
        else existingAccount.alerts = removeDupeAlerts((existingAccount.alerts || []).concat(accounts[i].alerts || []));
    }

    if(accounts.length !== newAccounts.length) {
        json.accounts = newAccounts;
        saveUserJson(id, json);
    }

    return json;
}

