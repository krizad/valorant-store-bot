import fs from "node:fs";
import path from "node:path";
import express from "express";
import { checks, logFailure } from "./operationStatus.js";
import { getLoginSession, updateLoginSession } from "./sessionStore.js";
import { renderWebPortalHtml, renderExpiredOrInvalidHtml } from "./webPortalHtml.js";
import { renderHomePageHtml } from "./homePageHtml.js";
import { queueCookiesLogin, queueRedirectUrlLogin, waitForAuthQueueResponse } from "../valorant/authQueue.js";
import { getUser } from "../valorant/auth.js";
import { resolvePublicUrl } from "./config.js";
import { isRiotRedirectUrl } from "./util.js";

/**
 * Creates and starts a lightweight HTTP server for health monitoring,
 * external uptime pings (e.g. UptimeRobot) to prevent idle spindown/sleep,
 * and the Web Authentication Portal.
 */
export function startKeepAliveServer(port = process.env.PORT || 3000, getBotStatus = null) {
    const app = express();

    let discoveredPublicUrl = null;

    // Capture external public URL from incoming requests (fallback if PUBLIC_URL isn't set)
    app.use((req, res, next) => {
        if (!discoveredPublicUrl) {
            const candidate = resolvePublicUrl(req);
            if (candidate && !/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(candidate)) {
                discoveredPublicUrl = candidate;
            }
        }
        next();
    });

    // CORS middleware for Chrome Extension & cross-origin API requests
    app.use((req, res, next) => {
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
        if (req.method === "OPTIONS") {
            return res.sendStatus(204);
        }
        next();
    });

    app.use(express.json());

    // Extension download endpoint
    app.get(["/download/extension", "/download/extension.zip", "/download/valorant-store-helper.zip"], (req, res) => {
        const zipPath = path.join(process.cwd(), "assets", "valorant-store-helper.zip");
        if (!fs.existsSync(zipPath)) {
            return res.status(404).send("Extension package not found. Run npm run package:extension to generate it.");
        }
        res.setHeader("Content-Type", "application/zip");
        res.setHeader("Content-Disposition", 'attachment; filename="valorant-store-helper.zip"');
        res.sendFile(zipPath);
    });

    const startedAt = Date.now();
    const STARTUP_GRACE_MS = 90_000;
    const UNHEALTHY_DISCONNECT_MS = 120_000;
    let lastReadyAt = null;
    let disconnectedSince = null;

    // Health-check endpoint for UptimeRobot / cron pings
    app.get("/health", (req, res) => {
        const now = Date.now();
        const botStatus = typeof getBotStatus === "function" ? getBotStatus() : {};
        const isReady = Boolean(botStatus?.isReady);
        const strict = req.query.strict === "1" || req.query.strict === "true";

        if (isReady) {
            lastReadyAt = now;
            disconnectedSince = null;
        } else if (!disconnectedSince) {
            disconnectedSince = now;
        }

        const withinGrace = !lastReadyAt && (now - startedAt) < STARTUP_GRACE_MS;
        const disconnectDurationMs = disconnectedSince ? now - disconnectedSince : 0;
        const healthy = isReady || (!strict && withinGrace) || (!strict && disconnectDurationMs < UNHEALTHY_DISCONNECT_MS);

        res.status(healthy ? 200 : 503).json({
            status: isReady ? "alive" : (healthy ? "starting" : "unhealthy"),
            uptime: Math.floor(process.uptime()),
            timestamp: new Date(now).toISOString(),
            memory: process.memoryUsage(),
            bot: botStatus,
            checks,
            ...(isReady ? {} : { disconnectedForSec: Math.floor(disconnectDurationMs / 1000) })
        });
    });

    // Strict readiness probe (returns 200 only when Discord Gateway is ready)
    app.get("/ready", (req, res) => {
        const botStatus = typeof getBotStatus === "function" ? getBotStatus() : {};
        const isReady = Boolean(botStatus?.isReady);
        res.status(isReady ? 200 : 503).json({
            ready: isReady,
            timestamp: new Date().toISOString(),
            bot: botStatus
        });
    });

    // Machine-readable status with exact values: unlike /health there is no
    // grace window — this always answers 200 and lets "ok" carry readiness.
    app.get("/api/status", (req, res) => {
        const now = Date.now();
        const botStatus = typeof getBotStatus === "function" ? getBotStatus() : {};
        const isReady = Boolean(botStatus?.isReady);
        const disconnectDurationMs = disconnectedSince ? now - disconnectedSince : 0;
        const readyAtMs = botStatus?.readyAt ? Date.parse(botStatus.readyAt) : null;
        const mem = process.memoryUsage();
        res.status(200).json({
            ok: isReady,
            service: "valorant-store-bot",
            timestamp: new Date(now).toISOString(),
            uptime: {
                seconds: Math.floor((now - startedAt) / 1000),
                startedAt: new Date(startedAt).toISOString(),
                readyAt: botStatus?.readyAt ?? null,
                readyForSec: readyAtMs && isReady ? Math.floor((now - readyAtMs) / 1000) : null,
            },
            discord: {
                ready: isReady,
                ping: botStatus?.ping ?? null,
                tag: botStatus?.tag ?? null,
                id: botStatus?.id ?? null,
                guilds: botStatus?.guildCount ?? null,
                users: botStatus?.userCount ?? null,
                disconnectedForSec: Math.floor(disconnectDurationMs / 1000),
            },
            process: {
                node: process.version,
                pid: process.pid,
                env: process.env.NODE_ENV ?? "production",
                memory: {
                    rssMb: Math.round(mem.rss / 1024 / 1024),
                    heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
                },
            },
            links: {
                home: "/",
                health: "/health",
                extension: "/download/extension",
            },
        });
    });

    app.get("/", (req, res) => {
        res.status(200).setHeader("Content-Type", "text/html; charset=utf-8");
        res.send(renderHomePageHtml({ publicUrl: resolvePublicUrl(req) }));
    });

    // Web Authentication Portal Page
    app.get(["/auth", "/auth/login"], (req, res) => {
        const token = req.query.token;
        const lang = req.query.lang || "en";
        const session = getLoginSession(token);

        if (!session) {
            return res.status(400).send(renderExpiredOrInvalidHtml(null, lang));
        }

        const publicUrl = resolvePublicUrl(req);
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.status(200).send(renderWebPortalHtml({ session, publicUrl, lang }));
    });

    // Web Portal Submission Endpoint
    app.post("/api/auth/submit", async (req, res) => {
        const { token, cookies: rawCookies, lang = "en" } = req.body || {};
        const isTh = lang === "th";

        if (!token) {
            return res.status(400).json({ success: false, error: isTh ? "ไม่พบเซสชันโทเคน" : "Missing session token" });
        }

        const session = getLoginSession(token);
        if (!session) {
            return res.status(400).json({
                success: false,
                error: isTh
                    ? "เซสชันหมดอายุหรือไม่ถูกต้อง กรุณากด /login ใน Discord อีกครั้ง"
                    : "Session expired or invalid. Please run /login in Discord again."
            });
        }

        // sessions are one-time: once a login succeeded, the token must not be reused
        // to attach a different Riot session
        if (session.status === "success") {
            return res.status(400).json({
                success: false,
                error: isTh
                    ? "เซสชันนี้ถูกใช้งานไปแล้ว กรุณากด /login ใน Discord เพื่อรับลิงก์ใหม่"
                    : "This session has already been used. Please run /login in Discord for a new link."
            });
        }

        let input = (rawCookies || "").trim();
        if (!input) {
            return res.status(400).json({
                success: false,
                error: isTh
                    ? "กรุณาระบุ URL ที่ล็อกอินสำเร็จ หรือ ssid cookie"
                    : "Please provide a valid login URL or ssid cookie."
            });
        }

        try {
            let authResult;
            if (isRiotRedirectUrl(input)) {
                authResult = await queueRedirectUrlLogin(session.userId, input);
            } else {
                if (!input.includes("=")) {
                    input = `ssid=${input}`;
                }
                authResult = await queueCookiesLogin(session.userId, input);
            }

            if (authResult?.inQueue) authResult = await waitForAuthQueueResponse(authResult);

            const user = getUser(session.userId);
            if (authResult?.success && user) {
                updateLoginSession(token, {
                    status: "success",
                    username: user.username
                });
                console.log(`[WebPortal] User ${session.userTag} (${session.userId}) authenticated successfully as ${user.username}`);
                return res.status(200).json({ success: true, username: user.username });
            } else {
                updateLoginSession(token, {
                    status: "failed",
                    error: authResult?.error || "Invalid auth data"
                });
                return res.status(400).json({
                    success: false,
                    error: authResult?.accountLimit
                        ? (isTh ? "เพิ่มบัญชีไม่ได้ เนื่องจากบัญชีเต็มแล้ว" : "Account limit reached.")
                        : isTh
                        ? "เข้าสู่ระบบไม่สำเร็จ ข้อมูลไม่ถูกต้องหรือโทเคนหมดอายุแล้ว กรุณาลองใหม่อีกครั้ง"
                        : "Login failed. Invalid authentication data or token expired. Please try again."
                });
            }
        } catch (e) {
            logFailure("WebPortal", e);
            return res.status(500).json({
                success: false,
                error: isTh ? "เกิดข้อผิดพลาด กรุณาลองอีกครั้ง" : "Please try again later."
            });
        }
    });

    // Session Status Check Endpoint
    app.get("/api/auth/status", (req, res) => {
        const token = req.query.token;
        const session = getLoginSession(token);
        if (!session) {
            return res.status(200).json({ status: "expired" });
        }
        res.status(200).json({
            status: session.status,
            username: session.username,
            error: session.error
        });
    });

    const isPassenger = typeof PhusionPassenger !== "undefined";
    const listenTarget = isPassenger ? "passenger" : port;
    const server = app.listen(listenTarget, () => {
        if (isPassenger) {
            console.log("[Keep-Alive] HTTP server listening via Phusion Passenger");
        } else {
            console.log(`[Keep-Alive] HTTP server listening on port ${port}`);
        }
    });

    server.on("error", (err) => {
        if (err.code === "EADDRINUSE") {
            // in sharded mode every worker runs this; only the one that got the port serves HTTP
            console.warn(`[Keep-Alive] Port ${port} is already in use — the health/portal endpoints are served by the other process.`);
        } else {
            console.error("[Keep-Alive] HTTP server error:", err);
        }
    });

    // Self-ping loop for shared hosting (Phusion Passenger idle timeout ~60s):
    // sends an external HTTP request to /health every 25s so Passenger resets its idle timer.
    const selfPingEnv = (process.env.KEEP_ALIVE_SELF_PING || "").trim().toLowerCase();
    const runningUnderPassenger = isPassenger || process.env.IN_PASSENGER === "1";
    const selfPingEnabled = selfPingEnv === "true" || (runningUnderPassenger && selfPingEnv !== "false");

    if (selfPingEnabled) {
        const rawInterval = Number.parseInt(process.env.KEEP_ALIVE_INTERVAL_MS || "25000", 10);
        const intervalMs = Number.isFinite(rawInterval) ? Math.min(50_000, Math.max(10_000, rawInterval)) : 25_000;
        let pingInFlight = false;
        let loggedActiveUrl = null;
        let lastWarnAt = 0;

        const runSelfPing = async () => {
            if (pingInFlight) return;

            let baseUrl = resolvePublicUrl();
            if (/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(baseUrl)) {
                if (discoveredPublicUrl) {
                    baseUrl = discoveredPublicUrl;
                } else if (isPassenger) {
                    // On Passenger without PUBLIC_URL or an initial external request, skip localhost
                    return;
                }
            }

            const targetUrl = `${baseUrl}/health`;
            if (loggedActiveUrl !== targetUrl) {
                loggedActiveUrl = targetUrl;
                console.log(`[Keep-Alive] Self-ping active -> ${targetUrl} (every ${Math.round(intervalMs / 1000)}s)`);
            }

            pingInFlight = true;
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 5000);
            try {
                const res = await fetch(targetUrl, {
                    method: "GET",
                    signal: controller.signal,
                    headers: { "User-Agent": "ValorantStoreBot-KeepAlive/1.0" }
                });
                if (!res.ok && res.status !== 503 && Date.now() - lastWarnAt > 5 * 60 * 1000) {
                    lastWarnAt = Date.now();
                    console.warn(`[Keep-Alive] Self-ping returned HTTP ${res.status}`);
                }
            } catch (err) {
                if (Date.now() - lastWarnAt > 5 * 60 * 1000) {
                    lastWarnAt = Date.now();
                    console.warn(`[Keep-Alive] Self-ping failed (${targetUrl}):`, err?.message || err);
                }
            } finally {
                clearTimeout(timeout);
                pingInFlight = false;
            }
        };

        const selfPingTimer = setInterval(() => {
            void runSelfPing();
        }, intervalMs);
        selfPingTimer.unref?.();

        // Trigger first check shortly after config/startup settles
        const initialTimer = setTimeout(() => {
            void runSelfPing();
        }, 10_000);
        initialTimer.unref?.();

        server.on("close", () => {
            clearInterval(selfPingTimer);
            clearTimeout(initialTimer);
        });
    }

    return server;
}
