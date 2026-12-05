import "dotenv/config";
import {loadConfig} from "./misc/config.js";
import {startBot, client} from "./discord/bot.js";
import {destroyTasks} from "./discord/tasks.js";
import {loadLogger} from "./misc/logger.js";
import {transferUserDataFromOldUsersJson} from "./valorant/auth.js";
import {flushSkinsJSON} from "./valorant/cache.js";
import {startKeepAliveServer} from "./misc/keepAliveServer.js";
import {autoMigrateIfEmpty, closeDatabase} from "./services/database.js";

/* Valorant Daily Store Discord Bot
 * Enhanced with HTTP Keep-Alive & Web Authentication Portal
 */

// 1. Start HTTP Keep-Alive server immediately for health monitoring / uptime pings
const HTTP_PORT = process.env.PORT || 3000;
const httpServer = startKeepAliveServer(HTTP_PORT, () => ({
    isReady: client?.isReady?.() || false,
    ping: client?.ws?.ping ?? -1,
    tag: client?.user?.tag || null,
    id: client?.user?.id ?? null,
    guildCount: client?.guilds?.cache?.size ?? null,
    userCount: client?.guilds?.cache?.reduce?.((acc, guild) => acc + (guild.memberCount || 0), 0) ?? null,
    readyAt: client?.readyAt ? new Date(client.readyAt).toISOString() : null
}));

// 2. Load configuration & start Discord client
const config = loadConfig();
if(config) {
    loadLogger();
    transferUserDataFromOldUsersJson();
    autoMigrateIfEmpty();
    startBot();
} else {
    // without a token the bot can never start — don't leave a zombie process
    // whose /health endpoint reports "alive" to uptime pingers
    console.error("[Startup] No bot token configured, exiting. The keep-alive server will NOT report healthy.");
    process.exit(1);
}

// 3. Connection Resiliency & Gateway Auto-Reconnect Watchdog
let disconnectedAt = null;
const GATEWAY_WATCHDOG_MS = 5 * 60 * 1000; // 5 minutes disconnected -> exit so supervisor restarts

if (client) {
    client.on("clientReady", () => {
        disconnectedAt = null;
    });

    client.on("shardDisconnect", (event, id) => {
        if (!disconnectedAt) disconnectedAt = Date.now();
        console.warn(`[Discord Gateway] Shard ${id} disconnected (Code: ${event.code}). Auto-reconnecting...`);
    });

    client.on("shardReconnecting", (id) => {
        if (!disconnectedAt) disconnectedAt = Date.now();
        console.log(`[Discord Gateway] Shard ${id} reconnecting...`);
    });

    client.on("shardResume", (id) => {
        disconnectedAt = null;
        console.log(`[Discord Gateway] Shard ${id} resumed.`);
    });

    client.on("shardError", (error, id) => {
        console.error(`[Discord Gateway] Shard ${id} error:`, error.message);
    });

    setInterval(() => {
        if (client.isReady()) {
            disconnectedAt = null;
            return;
        }
        if (!disconnectedAt) disconnectedAt = Date.now();
        if (Date.now() - disconnectedAt > GATEWAY_WATCHDOG_MS) {
            console.error("[Watchdog] Discord client remained disconnected for >5m. Exiting for clean restart.");
            process.exit(1);
        }
    }, 60_000).unref();
}

// 4. Graceful shutdown (flush pending skins.json & close SQLite cleanly)
let shuttingDown = false;
const gracefulShutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Process] Received ${signal}, shutting down gracefully...`);
    try {
        destroyTasks();
        await flushSkinsJSON();
        closeDatabase();
        if (client) client.destroy();
        if (httpServer) httpServer.close();
    } catch (err) {
        console.error("[Process] Error during graceful shutdown:", err);
    } finally {
        process.exit(0);
    }
};

process.on("SIGINT", () => void gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => void gracefulShutdown("SIGTERM"));

// 5. Global safety net against unhandled process crashes on shared hosting
process.on("unhandledRejection", (reason) => {
    console.error("[Process] Unhandled Promise Rejection:", reason);
});

process.on("uncaughtException", (err) => {
    console.error("[Process] Uncaught Exception:", err?.stack || err);
});
