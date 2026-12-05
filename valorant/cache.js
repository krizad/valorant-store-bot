import { asyncReadJSONFile, fetch, itemTypes, safeDump, userRegion } from "../misc/util.js";
import { authUser, getUser, getUserList } from "./auth.js";
import config from "../misc/config.js";
import fuzzysort from "fuzzysort";
import fs from "fs";
import path from "path";
import { DEFAULT_VALORANT_LANG, discToValLang } from "../misc/languages.js";
import { client } from "../discord/bot.js";
import { sendShardMessage } from "../misc/shardMessage.js";
import { riotClientHeaders } from "../misc/util.js";

const formatVersion = 14;
let gameVersion;

let weapons, skins, rarities, buddies, sprays, cards, titles, bundles, battlepass;
let prices = { timestamp: null };

let skinsLoadedFromDisk = false;
let allSkinsCache = null;
let bundleItemPriceMap = new Map();

let saveTimer = null;
let saveInFlight = null;
let pendingSaveFilename = null;

const invalidateSkinsCache = () => {
    allSkinsCache = null;
};

const rebuildBundlePriceMap = () => {
    bundleItemPriceMap.clear();
    if (!bundles || typeof bundles !== "object") return;
    for (const bundle of Object.values(bundles)) {
        if (!bundle || typeof bundle !== "object" || !Array.isArray(bundle.items)) continue;
        for (const item of bundle.items) {
            if (item?.uuid && item?.price && !bundleItemPriceMap.has(item.uuid)) {
                bundleItemPriceMap.set(item.uuid, item.price);
            }
        }
    }
};

export const clearCache = () => {
    weapons = skins = rarities = buddies = sprays = cards = titles = bundles = battlepass = null;
    prices = { timestamp: null };
    skinsLoadedFromDisk = false;
    bundleItemPriceMap.clear();
    invalidateSkinsCache();
};

const assertOkJson = (req, label) => {
    if (req.statusCode !== 200) {
        throw new Error(`${label} returned HTTP ${req.statusCode}`);
    }
    const json = JSON.parse(req.body);
    if (json.status !== 200) {
        throw new Error(`${label} payload status is ${json.status}`);
    }
    return json;
};

export const getValorantVersion = async () => {
    console.log("Fetching current valorant version...");

    const req = await fetch("https://valorant-api.com/v1/version");
    const json = assertOkJson(req, "Valorant version");

    return json.data;
};

export const loadSkinsJSON = async (filename = "data/skins.json") => {
    const jsonData = await asyncReadJSONFile(filename).catch(() => null);
    if (!jsonData || jsonData.formatVersion !== formatVersion) return false;

    if (!gameVersion && jsonData.gameVersion) gameVersion = jsonData.gameVersion;
    weapons = jsonData.weapons;
    skins = jsonData.skins;
    prices = jsonData.prices || { timestamp: null };
    rarities = jsonData.rarities;
    bundles = jsonData.bundles;
    buddies = jsonData.buddies;
    sprays = jsonData.sprays;
    cards = jsonData.cards;
    titles = jsonData.titles;
    battlepass = jsonData.battlepass;
    skinsLoadedFromDisk = true;
    rebuildBundlePriceMap();
    invalidateSkinsCache();
    return true;
};

const writeSkinsJSONAsync = async (filename = "data/skins.json") => {
    const dir = path.dirname(filename);
    if (dir && dir !== "." && !fs.existsSync(dir)) {
        await fs.promises.mkdir(dir, { recursive: true });
    }
    const payload = JSON.stringify({
        formatVersion,
        gameVersion,
        weapons,
        skins,
        prices,
        bundles,
        rarities,
        buddies,
        sprays,
        cards,
        titles,
        battlepass
    });
    const tmpPath = `${filename}.tmp`;
    await fs.promises.writeFile(tmpPath, payload, "utf-8");
    await fs.promises.rename(tmpPath, filename);
};

export const saveSkinsJSON = (filename = "data/skins.json") => {
    scheduleSaveSkinsJSON(filename);
};

export const scheduleSaveSkinsJSON = (filename = "data/skins.json", delayMs = 2000) => {
    pendingSaveFilename = filename;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
        saveTimer = null;
        void saveSkinsJSONNow(pendingSaveFilename);
    }, delayMs);
    saveTimer.unref?.();
};

export const saveSkinsJSONNow = async (filename = "data/skins.json") => {
    if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
    }
    const target = filename || pendingSaveFilename || "data/skins.json";
    pendingSaveFilename = null;

    if (saveInFlight) {
        try {
            await saveInFlight;
        } catch {}
    }

    saveInFlight = writeSkinsJSONAsync(target).catch((err) => {
        console.error("[Cache] Failed saving skins.json:", err?.message || err);
    });
    try {
        await saveInFlight;
    } finally {
        saveInFlight = null;
    }
};

export const flushSkinsJSON = async () => {
    if (saveTimer || pendingSaveFilename) {
        await saveSkinsJSONNow(pendingSaveFilename || "data/skins.json");
    } else if (saveInFlight) {
        await saveInFlight;
    }
};

// while a fetchData is in flight, other callers wait for it instead of
// re-fetching the same lists in parallel (cache stampede on a cold cache)
let inFlightFetch = null;

export const fetchData = async (types = null, checkVersion = false) => {
    while (inFlightFetch) {
        await inFlightFetch;
    }

    const fetchPromise = (async () => {
        try {
            // Only load skins.json from disk if not yet in memory (avoids parsing 16MB every 15m)
            if (!skinsLoadedFromDisk) {
                await loadSkinsJSON();
            }

            if (checkVersion || !gameVersion) {
                try {
                    gameVersion = (await getValorantVersion()).manifestId;
                } catch (err) {
                    // If we already have cached data in memory, keep running instead of crashing
                    console.warn("[Cache] Could not check Valorant version:", err?.message || err);
                    if (!gameVersion) return;
                }
            }

            const fetchAll = types === null;
            const wants = (key) => fetchAll || (Array.isArray(types) && types.includes(key));

            const promises = [];

            if (wants("skins") && (!skins || skins.version !== gameVersion)) promises.push(getSkinList(gameVersion));
            if (wants("bundles") && (!bundles || bundles.version !== gameVersion)) promises.push(getBundleList(gameVersion));
            if (wants("rarities") && (!rarities || rarities.version !== gameVersion)) promises.push(getRarities(gameVersion));
            if (wants("buddies") && (!buddies || buddies.version !== gameVersion)) promises.push(getBuddies(gameVersion));
            if (wants("cards") && (!cards || cards.version !== gameVersion)) promises.push(getCards(gameVersion));
            if (wants("sprays") && (!sprays || sprays.version !== gameVersion)) promises.push(getSprays(gameVersion));
            if (wants("titles") && (!titles || titles.version !== gameVersion)) promises.push(getTitles(gameVersion));
            if (wants("battlepass") && (!battlepass || battlepass.version !== gameVersion)) promises.push(fetchBattlepassInfo(gameVersion));

            const shouldFetchPrices = wants("prices") && (!prices || prices.version !== gameVersion || !prices.timestamp || (Date.now() - prices.timestamp > 24 * 60 * 60 * 1000));
            if (shouldFetchPrices) promises.push(getPrices(gameVersion));

            if (promises.length === 0) return;
            await Promise.all(promises);

            skinsLoadedFromDisk = true;
            await saveSkinsJSONNow();

            // we fetched the skins, tell other shards to load them
            if (client.shard) sendShardMessage({ type: "skinsReload" });
        } catch (e) {
            console.error("There was an error while trying to fetch skin data!");
            console.error(e);
        }
    })();

    inFlightFetch = fetchPromise;
    try {
        await fetchPromise;
    } finally {
        if (inFlightFetch === fetchPromise) inFlightFetch = null;
    }
};

export const getSkinList = async (gameVersion) => {
    console.log("Fetching valorant skin list...");

    const req = await fetch("https://valorant-api.com/v1/weapons?language=all");
    const json = assertOkJson(req, "Valorant skins");

    skins = { version: gameVersion };
    weapons = {};
    for (const weapon of json.data) {
        weapons[weapon.uuid] = {
            uuid: weapon.uuid,
            names: weapon.displayName,
            icon: weapon.displayIcon,
            defaultSkinUuid: weapon.defaultSkinUuid,
        };
        for (const skin of weapon.skins) {
            const levelOne = skin.levels[0];

            let icon;
            if (skin.themeUuid === "5a629df4-4765-0214-bd40-fbb96542941f") { // default skins
                icon = skin.chromas[0] && skin.chromas[0].fullRender;
            } else {
                for (let i = 0; i < skin.levels.length; i++) {
                    if (skin.levels[i] && skin.levels[i].displayIcon) {
                        icon = skin.levels[i].displayIcon;
                        break;
                    }
                }
            }
            if (!icon) icon = null;
            skins[levelOne.uuid] = {
                uuid: levelOne.uuid,
                skinUuid: skin.uuid,
                weapon: weapon.uuid,
                names: skin.displayName,
                icon: icon,
                rarity: skin.contentTierUuid,
                defaultSkinUuid: weapon.defaultSkinUuid,
                levels: skin.levels,
                chromas: skin.chromas,
            };
        }
    }

    invalidateSkinsCache();
};

const getPrices = async (gameVersion, id = null) => {
    if (!config.fetchSkinPrices) return false;

    if (!prices) prices = {};

    // if no ID is passed, try with available users
    if (id === null) {
        for (const userId of getUserList()) {
            const user = getUser(userId);
            if (!user?.auth) continue;

            const res = await getPrices(gameVersion, userId);
            // If the endpoint is permanently deprecated (404), stop trying other users
            if (res === 404 || res === true) break;
        }
        prices.version = gameVersion;
        prices.timestamp = Date.now();
        invalidateSkinsCache();
        return false;
    }

    let user = getUser(id);
    if (!user) return false;

    const authSuccess = await authUser(id);
    if (!authSuccess.success || !user.auth?.rso || !user.auth?.ent || !user.region) return false;

    user = getUser(id);
    console.log(`Fetching skin prices using ${user.username}'s access token...`);

    // https://github.com/techchrism/valorant-api-docs/blob/trunk/docs/Store/GET%20Store_GetOffers.md
    try {
        const req = await fetch(`https://pd.${userRegion(user)}.a.pvp.net/store/v1/offers/`, {
            headers: {
                "Authorization": "Bearer " + user.auth.rso,
                "X-Riot-Entitlements-JWT": user.auth.ent,
                ...riotClientHeaders(),
            }
        });

        if (req.statusCode === 200) {
            const json = JSON.parse(req.body);
            if (json.Offers && Array.isArray(json.Offers)) {
                for (const offer of json.Offers) {
                    prices[offer.OfferID] = offer.Cost[Object.keys(offer.Cost)[0]];
                }
                prices.version = gameVersion;
                prices.timestamp = Date.now();
                invalidateSkinsCache();
                return true;
            }
        } else if (req.statusCode === 404) {
            console.log(`Riot store/v1/offers/ returned 404 (deprecated endpoint). Using cached and storefront prices.`);
            prices.version = gameVersion;
            prices.timestamp = Date.now();
            return 404;
        } else {
            console.log(`Riot store/v1/offers/ returned ${req.statusCode} (deprecated endpoint). Using cached and storefront prices.`);
        }
    } catch (e) {
        console.warn("Could not fetch skin prices from store/v1/offers:", e.message || e);
    }

    prices.version = gameVersion;
    prices.timestamp = Date.now();

    return false;
};

export const addPrice = (uuid, price) => {
    if (!prices) prices = {};
    if (prices[uuid] === price) return;
    prices[uuid] = price;
    invalidateSkinsCache();
    scheduleSaveSkinsJSON();
};

export const addPrices = (priceMap) => {
    if (!prices) prices = {};
    let changed = false;
    for (const [uuid, price] of Object.entries(priceMap)) {
        if (prices[uuid] !== price) {
            prices[uuid] = price;
            changed = true;
        }
    }
    if (changed) {
        invalidateSkinsCache();
        scheduleSaveSkinsJSON();
    }
};

const getBundleList = async (gameVersion) => {
    console.log("Fetching valorant bundle list...");

    const req = await fetch("https://valorant-api.com/v1/bundles?language=all");
    const json = assertOkJson(req, "Valorant bundles");

    bundles = { version: gameVersion };
    for (const bundle of json.data) {
        bundles[bundle.uuid] = {
            uuid: bundle.uuid,
            names: bundle.displayName,
            subNames: bundle.displayNameSubText,
            descriptions: bundle.extraDescription,
            icon: bundle.displayIcon,
            items: null,
            price: null,
            basePrice: null,
            expires: null,
            last_seen: null
        };
    }

    rebuildBundlePriceMap();
};

export const addBundleData = async (bundleData) => {
    await fetchData(["bundles"]);

    const bundle = bundles?.[bundleData.uuid];
    if (bundle) {
        bundle.items = bundleData.items.map(item => {
            if (item.uuid && item.price) {
                bundleItemPriceMap.set(item.uuid, item.price);
            }
            return {
                uuid: item.uuid,
                type: item.type,
                price: item.price,
                basePrice: item.basePrice,
                discount: item.discount,
                amount: item.amount
            };
        });
        bundle.price = bundleData.price;
        bundle.basePrice = bundleData.basePrice;
        bundle.expires = bundleData.expires;

        invalidateSkinsCache();
        scheduleSaveSkinsJSON();
    }
};

const getRarities = async (gameVersion) => {
    if (!config.fetchSkinRarities) return false;

    console.log("Fetching skin rarities list...");

    const req = await fetch("https://valorant-api.com/v1/contenttiers/");
    const json = assertOkJson(req, "Valorant rarities");

    rarities = { version: gameVersion };
    for (const rarity of json.data) {
        rarities[rarity.uuid] = {
            uuid: rarity.uuid,
            name: rarity.devName,
            icon: rarity.displayIcon,
            color: rarity.gradientColor
        };
    }

    return true;
};

export const getBuddies = async (gameVersion) => {
    console.log("Fetching gun buddies list...");

    const req = await fetch("https://valorant-api.com/v1/buddies?language=all");
    const json = assertOkJson(req, "Valorant buddies");

    buddies = { version: gameVersion };
    for (const buddy of json.data) {
        const levelOne = buddy.levels[0];
        buddies[levelOne.uuid] = {
            uuid: levelOne.uuid,
            names: buddy.displayName,
            icon: levelOne.displayIcon
        };
    }
};

export const getCards = async (gameVersion) => {
    console.log("Fetching player cards list...");

    const req = await fetch("https://valorant-api.com/v1/playercards?language=all");
    const json = assertOkJson(req, "Valorant cards");

    cards = { version: gameVersion };
    for (const card of json.data) {
        cards[card.uuid] = {
            uuid: card.uuid,
            names: card.displayName,
            icons: {
                small: card.smallArt,
                wide: card.wideArt,
                large: card.largeArt
            }
        };
    }
};

export const getSprays = async (gameVersion) => {
    console.log("Fetching sprays list...");

    const req = await fetch("https://valorant-api.com/v1/sprays?language=all");
    const json = assertOkJson(req, "Valorant sprays");

    sprays = { version: gameVersion };
    for (const spray of json.data) {
        sprays[spray.uuid] = {
            uuid: spray.uuid,
            names: spray.displayName,
            icon: spray.fullTransparentIcon || spray.displayIcon
        };
    }
};

export const getTitles = async (gameVersion) => {
    console.log("Fetching player titles list...");

    const req = await fetch("https://valorant-api.com/v1/playertitles?language=all");
    const json = assertOkJson(req, "Valorant titles");

    titles = { version: gameVersion };
    for (const title of json.data) {
        titles[title.uuid] = {
            uuid: title.uuid,
            names: title.displayName,
            text: title.titleText
        };
    }
};

export const fetchBattlepassInfo = async (gameVersion) => {
    console.log("Fetching battlepass UUID and end date...");

    // fetch seasons data (current act end date)
    const req1 = await fetch("https://valorant-api.com/v1/seasons");
    const seasons_json = assertOkJson(req1, "Valorant seasons");

    // fetch battlepass data (battlepass uuid)
    const req2 = await fetch("https://valorant-api.com/v1/contracts");
    const contracts_json = assertOkJson(req2, "Valorant contracts");

    const all_acts = seasons_json.data.filter(season => season.type === "EAresSeasonType::Act");
    all_acts.sort((a, b) => new Date(a.startTime) - new Date(b.startTime));
    all_acts.reverse();

    const all_bp_contracts = contracts_json.data.filter(contract => contract.content.relationType === "Season");

    let currentSeason = null;
    let currentBattlepass = null;
    for (const act of all_acts) {
        const bp_contract = all_bp_contracts.find(contract => contract.content.relationUuid === act.uuid);
        if (bp_contract) {
            currentSeason = act;
            currentBattlepass = bp_contract;
            break;
        }
    }

    if (currentBattlepass && currentSeason) {
        battlepass = {
            version: gameVersion,
            uuid: currentBattlepass.uuid,
            end: currentSeason.endTime,
            chapters: currentBattlepass.content.chapters
        };
    }
};

export const getItem = async (uuid, type) => {
    switch (type) {
        case itemTypes.SKIN: return await getSkin(uuid);
        case itemTypes.BUDDY: return await getBuddy(uuid);
        case itemTypes.CARD: return await getCard(uuid);
        case itemTypes.SPRAY: return await getSpray(uuid);
        case itemTypes.TITLE: return await getTitle(uuid);
    }
};

const getPriceSync = (uuid) => {
    if (prices && prices[uuid]) return prices[uuid];

    const bundlePrice = bundleItemPriceMap.get(uuid);
    if (bundlePrice) return bundlePrice;

    // Fallback: estimate price from rarity tier if not yet cached from storefront
    const skin = skins && skins[uuid];
    const tierUuid = typeof skin?.rarity === "string" ? skin.rarity : skin?.rarity?.uuid;
    if (tierUuid) {
        const isMelee = skin.weapon === "2f59173c-4bed-b6c3-2191-dea9b58be9c7";
        if (tierUuid === "12683d76-48d7-84a3-4e09-6985794f0445") return isMelee ? 1750 : 875; // Select
        if (tierUuid === "0cebb8be-46d7-c12a-d306-e9907bfc5a25") return isMelee ? 2550 : 1275; // Deluxe
        if (tierUuid === "60bca009-4182-7998-dee7-b8a2558dc369") return isMelee ? 3550 : 1775; // Premium
        if (tierUuid === "e046854e-406c-37f4-6607-19a9ba8426fc") return isMelee ? 4350 : 2175; // Exclusive
        if (tierUuid === "411e4a55-4e59-7757-41f0-86a53f101bb5") return isMelee ? 4950 : 2475; // Ultra
    }

    return null;
};

export const getSkin = async (uuid, reloadData = true) => {
    if (reloadData && !skins) await fetchData(["skins", "prices"]);

    let skin = skins && skins[uuid];
    if (!skin) return null;

    skin.price = await getPrice(uuid);

    return skin;
};

export const getSkinFromSkinUuid = async (uuid, reloadData = true) => {
    if (reloadData && !skins) await fetchData(["skins", "prices"]);

    let skin = skins && Object.values(skins).find(skin => skin.skinUuid === uuid);
    if (!skin) return null;

    skin.price = await getPrice(skin.uuid);

    return skin;
};

export const getWeapon = async (uuid) => {
    if (!weapons) await fetchData(["skins"]);

    return weapons ? weapons[uuid] || null : null;
};

export const getPrice = async (uuid) => {
    if (!prices) await fetchData(["prices"]);
    if (!bundles) await fetchData(["bundles"]);
    return getPriceSync(uuid);
};

export const getRarity = async (uuid) => {
    if (!rarities) await fetchData(["rarities"]);
    if (rarities) return rarities[uuid] || null;
};

export const getAllSkins = async () => {
    if (!skins) await fetchData(["skins", "prices", "bundles"]);
    if (allSkinsCache) return allSkinsCache;

    if (!bundles) await fetchData(["bundles"]);
    allSkinsCache = Object.values(skins || {})
        .filter(o => o && typeof o === "object")
        .map(skin => {
            skin.price = getPriceSync(skin.uuid);
            return skin;
        });
    return allSkinsCache;
};

export const searchSkin = async (query, locale, limit = 20, threshold = -5000) => {
    await fetchData(["skins", "prices"]);

    const valLocale = discToValLang[locale];
    const keys = [`names.${valLocale}`];
    if (valLocale !== DEFAULT_VALORANT_LANG) keys.push(`names.${DEFAULT_VALORANT_LANG}`);

    const allSkins = await getAllSkins();
    return fuzzysort.go(query, allSkins, {
        keys: keys,
        limit: limit,
        threshold: threshold,
        all: true
    });
};

export const getBundle = async (uuid) => {
    await fetchData(["bundles"]);
    return bundles?.[uuid];
};

export const getAllBundles = () => {
    // reverse the array so that the older bundles are first
    return Object.values(bundles || {}).reverse().filter(o => o && typeof o === "object");
};

export const searchBundle = async (query, locale, limit = 20, threshold = -1000) => {
    await fetchData(["bundles"]);

    const valLocale = discToValLang[locale];
    const keys = [`names.${valLocale}`];
    if (valLocale !== DEFAULT_VALORANT_LANG) keys.push(`names.${DEFAULT_VALORANT_LANG}`);

    return fuzzysort.go(query, getAllBundles(), {
        keys: keys,
        limit: limit,
        threshold: threshold,
        all: true
    });
};

export const getBuddy = async (uuid) => {
    if (!buddies) await fetchData(["buddies"]);
    return buddies?.[uuid];
};

export const getSpray = async (uuid) => {
    if (!sprays) await fetchData(["sprays"]);
    return sprays?.[uuid];
};

export const getCard = async (uuid) => {
    if (!cards) await fetchData(["cards"]);
    return cards?.[uuid];
};

export const getTitle = async (uuid) => {
    if (!titles) await fetchData(["titles"]);
    return titles?.[uuid];
};

export const getBattlepassInfo = async () => {
    if (!battlepass) await fetchData(["battlepass"]);
    return battlepass;
};
