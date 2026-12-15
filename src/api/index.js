const express = require('express');
const session = require('express-session');
const log = require('./lib/log');

const app = express();
// Internal-only service: nginx reverse-proxies /api, /util and /auth to this
// port. It is never published to the host, so there is no host PORT mapping.
const PORT = process.env.APP_PORT || 3000;

/*
 --------- --------- --------- Bootstrap (design §2.4) --------- --------- ---------
 Order is critical: open DB -> schema -> seed must all succeed before the server
 accepts traffic. A failure here is fatal and unrecoverable (consistent with how
 the workers treat an unreadable settings file), so we log and exit(1).
*/
let db;
try {
    db = require('./db'); // (1) opens /usr/src/app/data/app.db + sets PRAGMAs
    const { applySchema } = require('./db/schema');
    const { seedJobConfig } = require('./db/seed-jobconfig');
    const { seedAdmin } = require('./db/seed');
    applySchema(db); // (2) CREATE TABLE IF NOT EXISTS ...
    seedJobConfig(db); // (3) synchronous insert-if-absent schedule/config seed (NIT-4)
    // (3b) One-time recordings reconcile scan (design_decisions.backfill_owner).
    // Wrapped so a scan error only logs and never blocks startup.
    try {
        const { runBackfill } = require('./services/recordings-backfill');
        runBackfill(db);
    } catch (err) {
        log.error('api: recordings backfill scan failed (non-fatal):', err);
    }
    // (4) seedAdmin is async (argon2); await it before listening.
    seedAdmin(db)
        .then(startServer)
        .catch((err) => {
            log.error('api: fatal — admin seed failed:', err);
            process.exit(1);
        });
} catch (err) {
    log.error('api: fatal — DB init/schema failed:', err);
    process.exit(1);
}

function startServer() {
    // (5) Session secret with an explicit empty/whitespace guard: compose injects
    // an unset host variable as the empty string, so a bare `||` would still pass
    // '' through — trim-check it and fall back deterministically with a warning.
    const raw = process.env.SESSION_SECRET;
    const secret = raw && raw.trim() ? raw : DEV_FALLBACK_SECRET;
    if (secret === DEV_FALLBACK_SECRET) {
        log.warn(
            'auth: SESSION_SECRET not set (or empty) — using insecure dev fallback; set SESSION_SECRET in production.'
        );
    }
    // (6) Assemble the app (session, body parser, user auth, routers, docs,
    // /healthz) — see app.js. The same factory is what the tests walk.
    const app = createApp({ db, sessionSecret: secret });
    log.info(`auth: trust proxy hops = ${app.get('trust proxy')}`);
    // Sweep expired frontend-user sessions and OIDC flows every 15 minutes.
    const sweepTimer = setInterval(() => {
        try {
            app.locals.sessions.sweep();
        } catch (err) {
            log.error('auth: user session sweep failed:', err.message);
        }
    }, 15 * 60 * 1000);
    sweepTimer.unref();

    // (8) Start the DB-driven scheduler AFTER the routers are mounted (NIT-4):
    // a scheduler failure must never block the HTTP server from coming up, and
    // the scheduler reads schedules fresh each tick so a UI change takes effect
    // without a restart (design §3.1, FR-3.4).
    const { startScheduler } = require('./scheduler');
    const schedulerTimer = startScheduler(db);

    // (8b) Telegram notification monitor (send-only; never polls Telegram).
    // Idle until enabled + configured in Settings; failures only log.
    const { startMonitor } = require('./notify/monitor');
    const monitorTimer = startMonitor({ db });
    // (9) Start the server.
    const server = app.listen(PORT, () => {
        log.info(`API service is running on port ${PORT}`);
    });

    // (10) Graceful shutdown (FEAT-002) — mirrors the recorder's handler shape.
    // ALL wiring stays INSIDE startServer() (the guarded real-boot path): index.js
    // opens the DB at top-level require and is never imported by tests, so adding
    // top-level handlers would leak process-wide state into the api suite. On
    // SIGTERM/SIGINT: stop the scheduler, stop accepting connections with
    // server.close(), then close the DB handle and exit 0. A bounded force-exit
    // guarantees shutdown cannot hang on a lingering keep-alive connection.
    let shuttingDown = false;
    function shutdown(signal) {
        if (shuttingDown) {
            return;
        }
        shuttingDown = true;
        log.info(`api: received ${signal}, shutting down`);

        if (schedulerTimer) {
            clearInterval(schedulerTimer);
        }
        clearInterval(monitorTimer);
        clearInterval(sweepTimer);

        server.close(() => {
            try {
                db.close();
            } catch {
                // already closed / closing failed — safe to ignore on shutdown.
            }
            log.info('api: shutdown complete, exiting 0');
            process.exit(0);
        });

        // Bounded fallback: a keep-alive connection could keep server.close()'s
        // callback from firing, so force-exit after a grace window. unref() so
        // this timer never keeps the process alive on its own.
        setTimeout(() => process.exit(0), 5000).unref();
    }

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
}
