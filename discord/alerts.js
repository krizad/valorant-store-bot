import {checks, logFailure, recordCheck} from "../misc/operationStatus.js";
import {
    fetchChannel,
    getChannelGuildId,
    removeAlertActionRow,
    removeDupeAlerts,
    skinNameAndEmoji,
    wait,
    removeAlertButton
} from "../misc/util.js";
import {authUser, getUser, getUserList} from "../valorant/auth.js";
import {getOffers} from "../valorant/shop.js";
import {getSkin} from "../valorant/cache.js";
import {alertsPageEmbed, authFailureMessage, basicEmbed, renderOffers, VAL_COLOR_1, skinEmbed} from "./embed.js";
import {client} from "./bot.js";
import config from "../misc/config.js";
import {l, s} from "../misc/languages.js";
import {readUserJson, saveUser} from "../valorant/accountSwitcher.js";
import {sendShardMessage} from "../misc/shardMessage.js";
import {VPEmoji} from "./emoji.js";
import {getSetting} from "../misc/settings.js";
import { ActionRowBuilder, escapeMarkdown } from "discord.js";

/* Alert format: {
 *     uuid: skin uuid
 *     channel_id: discord text channel id the alert was sent in
 * }
 * Each user should have one alert per skin.
 */

export const addAlert = (id, alert) => {
    const user = getUser(id);
    if(!user) return;

    user.alerts.push(alert);
    saveUser(user);
}

export const alertsForUser = (id, account=null) => {
    if(account === -1) { // -1 to get all alerts for user across accounts
        const user = readUserJson(id);
        if(!user) return [];

        return user.accounts.map(account => account.alerts || []).flat();
    }

    const user = getUser(id, account);
    if(user) return user.alerts;
    return [];
}

export const alertExists = (id, uuid) => {
    return alertsForUser(id).find(alert => alert.uuid === uuid) || false;
}

export const filteredAlertsForUser = async (interaction) => {
    let alerts = alertsForUser(interaction.user.id);

    // bring the alerts in this channel to the top
    const alertPriority = (alert) => {
        if(alert.channel_id === interaction.channelId) return 2;
        const channel = client.channels.cache.get(alert.channel_id)
        if(interaction.guild && channel && channel.client.channels.cache.get(alert.channel_id).guildId === interaction.guild.id) return 1;
        return 0;
    }
    alerts.sort((alert1, alert2) => alertPriority(alert2) - alertPriority(alert1));

    return alerts;
}

export const alertsPerChannelPerGuild = async () => {
    const guilds = {};
    for(const id of getUserList()) {
        const alerts = alertsForUser(id, -1);
        for(const alert of alerts) {
            const guildId = await getChannelGuildId(alert.channel_id);

            if(!(guildId in guilds)) guilds[guildId] = {};
            if(!(alert.channel_id in guilds[guildId])) guilds[guildId][alert.channel_id] = 1;
            else guilds[guildId][alert.channel_id]++;
        }
    }
    return guilds;
}

export const removeAlert = (id, uuid) => {
    const user = getUser(id);
    if(!user) return false;

    const alertCount = user.alerts.length;
    user.alerts = user.alerts.filter(alert => alert.uuid !== uuid);
    saveUser(user);
    return alertCount > user.alerts.length;
}

export async function getAlertOffers(fetchOffers, sleep = wait) {
    for (let retry = 0; ; retry++) {
        const result = await fetchOffers();
        if (result.success || retry >= 3) return result;
        if (result.maintenance) {
            await sleep(15 * 60_000);
        } else if (result.rateLimit) {
            // Never retry before Retry-After. Skip long or unknown blocks.
            if (typeof result.rateLimit !== "number") return result;
            const delay = Math.max(1000, result.rateLimit - Date.now());
            if (delay > Math.min(config.rateLimitCap || 600, 60) * 1000) return result;
            await sleep(delay);
        } else return result;
    }
}

async function notifyExpired(id, index, user, alerts, dailyChannel) {
    const current = getUser(id, index);
    if (!current || current.puuid !== user.puuid || current.authFailures >= config.authFailureStrikes) return;
    if (current.auth && current.auth.rso !== user.auth?.rso) return;
    const channels = new Set(alerts.map(alert => alert.channel_id));
    if (dailyChannel) channels.add(dailyChannel);
    current.authFailures++;
    saveUser(current);
    for (const channel_id of channels) {
        await sendCredentialsExpired(id, {channel_id, account: index});
    }
}

export const checkAlerts = async () => {
    if (client.shard && !client.shard.ids.includes(0)) return;
    if (checks.alerts.status === "running") return;
    checks.alerts.status = "running";
    let failed = false;
    let shouldWait = false;
    console.log("Checking new shop skins for alerts...");
    try {
        for (const id of getUserList()) {
            const data = readUserJson(id);
            if (!data) continue;
            for (let i = 1; i <= data.accounts.length; i++) {
                try {
                    const user = getUser(id, i);
                    if (!user?.auth) continue;
                    const dailyChannel = i === data.currentAccount && getSetting(id, "dailyShop");
                    const alerts = removeDupeAlerts(user.alerts);
                    if (!alerts.length && !dailyChannel) continue;
                    if (alerts.length !== user.alerts.length) {
                        user.alerts = alerts;
                        saveUser(user, i);
                    }
                    if (shouldWait) await wait(config.delayBetweenAlerts);
                    shouldWait = true;
                    const offers = await getAlertOffers(() => {
                        const current = getUser(id, i);
                        if (!current?.auth || current.puuid !== user.puuid) return {cancelled: true};
                        return getOffers(id, i);
                    });
                    shouldWait = !offers.cached;
                    if (offers.cancelled) continue;
                    if (!offers.success) {
                        failed = true;
                        if (offers.sessionExpired || offers.missingToken) {
                            await notifyExpired(id, i, user, alerts, dailyChannel);
                        }
                        continue;
                    }

                    const current = getUser(id, i);
                    if (!current?.auth || current.puuid !== user.puuid) continue;
                    if (current.authFailures) {
                        current.authFailures = 0;
                        saveUser(current);
                    }
                    if (dailyChannel && readUserJson(id)?.currentAccount === i) {
                        if (!await sendDailyShop(id, offers, dailyChannel, current)) failed = true;
                    }
                    const matches = alerts.filter(alert => offers.offers.includes(alert.uuid));
                    if (matches.length && !await sendAlert(id, i, matches, offers.expires)) failed = true;
                } catch (error) {
                    failed = true;
                    logFailure("Alert account", error);
                }
            }
        }
    } catch (error) {
        failed = true;
        logFailure("Alert scan", error);
    } finally {
        recordCheck("alerts", failed ? "partial_failure" : "ok");
        console.log("Finished checking alerts:", checks.alerts.status);
    }
};

export const sendAlert = async (id, account, alerts, expires, tryOnOtherShard=true, alertsLength=alerts.length) => {
    const user = client.users.cache.get(id);
    const username = user ? user.username : id;

    let sent = true;
    let filteredAlerts = {};
    /* filteredAlerts looks like this:
    {
        "channelId1": [{uuid: "skinUUID", channel_id: "channelId1"}, {uuid: "skinUUID2", channel_id: "channelId1"}],
        "channelId2": [{uuid: "skinUUID3", channel_id: "channelId2"}],
        "channelId3": [{uuid: "skinUUID5", channel_id: "channelId3"}]
    }
    */
    const valorantUser = getUser(id, account);
    if(!valorantUser) return;

    if(tryOnOtherShard)
    for(const alert of alerts) {
        if(!filteredAlerts[alert.channel_id]) filteredAlerts[alert.channel_id] = [alert];
        else filteredAlerts[alert.channel_id].push(alert);
    }
    else filteredAlerts[alerts[0].channel_id] = alerts

    for(const channel_id of Object.keys(filteredAlerts)) {

        const alertsArray = filteredAlerts[channel_id];

        const channel = await fetchChannel(channel_id);
        if(!channel) {
            if(client.shard && tryOnOtherShard) {
                sendShardMessage({
                    type: "alert",
                    alerts: filteredAlerts[channel_id],
                    id, account, expires, alertsLength
                });
            } else sent = false;
            continue;
        }

        console.log(`Sending alert for user ${username}...`);

        // Discord allows max 10 embeds per message and 5 buttons per ActionRow, so split into batches
        const ALERTS_PER_MESSAGE = 9; // leaves room for the header embed
        const batches = [];
        for(let i = 0; i < alertsArray.length; i += ALERTS_PER_MESSAGE) batches.push(alertsArray.slice(i, i + ALERTS_PER_MESSAGE));

        for(let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
            const batch = batches[batchIndex];
            const message = {
                content: batchIndex === 0 ? `<@${id}>` : null,
                embeds: [],
                components: []
            };
            const buttons = [];

            if(batchIndex === 0 && alertsArray.length === alertsLength && alertsLength > 1)
                message.embeds.push({
                    description: s(valorantUser).info.MULTIPLE_ALERT_HAPPENED.f({i: id, u: valorantUser.username, t: expires}, id),
                    color: VAL_COLOR_1
                });
            else if(batchIndex === 0 && alertsArray.length < alertsLength)
                message.embeds.push({
                    description: s(valorantUser).info.MULTIPLE_ALERT_HAPPENED_ON_DIFF_CHANNEL.f({i: id, u: valorantUser.username, t: expires, cid: client.application?.commands?.cache?.find(c => c.name === "alerts")?.id}, id),
                    color: VAL_COLOR_1
                });

            for(const alert of batch) {
                const skin = await getSkin(alert.uuid);
                if(!skin) {
                    sent = false;
                    console.error(`Skin ${alert.uuid} for alert not found in cache, skipping`);
                    continue;
                }
                console.log(`User ${valorantUser.username} has the skin ${l(skin.names)} in their shop!`); //only we see it, no need to see the skin name in another language
                if(alertsLength === 1){
                    message.embeds.push({
                        description: s(valorantUser).info.ALERT_HAPPENED.f({i: id, u: valorantUser.username, s: await skinNameAndEmoji(skin, channel, valorantUser), t: expires}, id),
                        color: VAL_COLOR_1,
                        thumbnail: {
                            url: skin.icon || undefined
                        }
                    });
                    buttons.push(removeAlertButton(id, alert.uuid, s(valorantUser).info.REMOVE_ALERT_BUTTON))
                } else {
                    message.embeds.push(await skinEmbed(alert.uuid, skin.price, id, await VPEmoji(id, channel), channel))
                    let skinName = l(skin.names, id)
                    if (skinName.length > 80) skinName = skinName.slice(0, 76) + " ...";
                    buttons.push(removeAlertButton(id, alert.uuid, skinName))
                }
            }

            for(let i = 0; i < buttons.length; i += 5) {
                message.components.push(new ActionRowBuilder().addComponents(...buttons.slice(i, i + 5)));
            }

            if(!message.embeds.length) continue;

            await channel.send(message).catch(error => {
                sent = false;
                logFailure("Discord skin alert", error);
            });
        }
    }
    return sent;
}

export const sendCredentialsExpired = async (id, alert, tryOnOtherShard=true) => {
    const channel = await fetchChannel(alert.channel_id);
    if(!channel) {
        if(client.shard && tryOnOtherShard) {
            sendShardMessage({
                type: "credentialsExpired",
                id, alert
            });
            return;
        }

        const user = await client.users.fetch(id).catch(() => {});
        if(user) console.error(`Please tell ${user.tag} that their credentials have expired, and that they should /login again. (I can't find the channel where the alert was set up)`);
        return;
    }

    if(channel.guild) {
        const memberInGuild = await channel.guild.members.fetch(id).catch(() => {});
        if(!memberInGuild) return; // the user is no longer in that guild
    }

    const valorantUser = getUser(id, alert.account);
    if(!valorantUser) return;
    const showName = readUserJson(id)?.accounts.length > 1 && !getSetting(id, "hideIgn");
    const name = showName && valorantUser.username ? "\n" + escapeMarkdown(valorantUser.username) : "";

    await channel.send({
        content: `<@${id}>`,
        embeds: [{
            description: s(valorantUser).error.AUTH_ERROR_ALERTS_HAPPENED.f({u: id}) + name,
            color: VAL_COLOR_1,
        }]
    }).catch(async e => {
        console.error(`Could not send message in #${channel.name}! Do I have the right role?`);

        try { // try to log the alert to the console
            const user = await client.users.fetch(id).catch(() => {});
            if(user) console.error(`Please tell ${user.tag} that their credentials have expired, and that they should /login again. Also tell them that they should fix their perms.`);
        } catch(e) {}

        logFailure("Discord alert", e);
    });
}

export const sendDailyShop = async (id, shop, channelId, valorantUser, tryOnOtherShard=true) => {
    const channel = await fetchChannel(channelId);
    if(!channel) {
        if(client.shard && tryOnOtherShard) {
            sendShardMessage({
                type: "dailyShop",
                id, shop, channelId, valorantUser
            });
            return true;
        }

        const user = await client.users.fetch(id).catch(() => {});
        if(user) console.error(`Please tell ${user.tag} that the daily shop is out! (I can't find the channel where the alert was set up)`);
        return;
    }

    const shouldPing = getSetting(id, "pingOnAutoDailyShop");
    const content = shouldPing ? `<@${id}>` : null;

    const rendered = await renderOffers(shop, id, valorantUser, await VPEmoji(id, channel));
    try {
        await channel.send({content, ...rendered});
        return true;
    } catch (error) {
        logFailure("Discord daily shop", error);
        return false;
    }
}

export const testAlerts = async (interaction) => {
    try {
        const channel = interaction.channel || await fetchChannel(interaction.channelId);
        await channel.send({
            embeds: [basicEmbed(s(interaction).info.ALERT_TEST)]
        });
        return true;
    } catch(e) {
        console.error(`${interaction.user.tag} tried to /testalerts, but failed!`);
        if(e.code === 50013) console.error("Failed with 'Missing Access' error");
        else if(e.code === 50001) console.error("Failed with 'Missing Permissions' error");
        else console.error(e);
        return false;
    }
}

export const fetchAlerts = async (interaction) => {
    const auth = await authUser(interaction.user.id);
    if(!auth.success) return authFailureMessage(interaction, auth, s(interaction).error.AUTH_ERROR_ALERTS);

    const channel = interaction.channel || await fetchChannel(interaction.channelId);
    const emojiString = await VPEmoji(interaction, channel);

    return await alertsPageEmbed(interaction, await filteredAlertsForUser(interaction), 0, emojiString);
}
