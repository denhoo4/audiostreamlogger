/**
 * Express app assembly (design §2.3). `createApp({db})` builds the whole api
 * app so tests can walk and boot the real thing; index.js only does the DB
 * bootstrap and listens.
 *
 * Every layer is added through `use()` / `mount()`, which record what was
 * mounted in `app.locals.registry`. The route-classification test relies on
 * that record (express/router does not expose mount prefixes), and asserts the
 * record matches `app.router.stack`, so a raw `app.get/app.use` fails the build.
 */
const express = require('express');
const session = require('express-session');
const log = require('./lib/log');
const { createMounter } = require('./lib/mounter');
const { createUserSessions } = require('./auth/user-sessions');
const { createUserService } = require('./auth/user-service');
const { createAuthConfig } = require('./services/auth-config');
const { createUserMiddleware } = require('./auth/user-middleware');
const { createRateLimiter } = require('./auth/rate-limit');
const { createOidc } = require('./auth/oidc');
const { createAppAuthRouter, createInternalRouter } = require('./routes/app-auth');
const { createAdminAuthRouter } = require('./routes/admin-auth');

const DEV_FALLBACK_SECRET = 'dev-insecure-session-secret-change-me';

/**
 * @param {object} opts
 * @param {import('node:sqlite').DatabaseSync} opts.db
 * @param {string} [opts.sessionSecret]
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {() => number} [opts.clock]
 * @param {typeof fetch} [opts.fetchImpl]
 */
function createApp({ db, sessionSecret, env = process.env, clock = Date.now, fetchImpl = globalThis.fetch }) {
    const app = express();
    const hops = Number(env.TRUST_PROXY_HOPS ?? 1);
    app.set('trust proxy', Number.isInteger(hops) && hops >= 0 ? hops : 1);

    const { use, mount } = createMounter(app);

    // Services over the injected db.
    const authConfig = createAuthConfig({ db, env });
    const sessions = createUserSessions({
        db,
        clock,
        getSessionDays: () => authConfig.getSessionDays(),
    });
    const users = createUserService({
        db,
        getAllowedDomains: () => authConfig.getAllowedDomains(),
    });
    const limiter = createRateLimiter({ clock });
    const userMw = createUserMiddleware({ sessions, authConfig });
    const oidc = createOidc({ db, authConfig, users, fetchImpl, clock });
    Object.assign(app.locals, { db, authConfig, sessions, users, limiter, userMw, oidc, env, clock, fetchImpl });
    app.locals.sessionSecret = sessionSecret;

    const internalRouter = createInternalRouter(app.locals);
    const appAuthRouter = createAppAuthRouter(app.locals);

    // nginx auth_request target: BEFORE the admin session middleware so audio
    // subrequests never touch the admin session store.
    mount('/', internalRouter);

    const secret = sessionSecret && sessionSecret.trim() ? sessionSecret : DEV_FALLBACK_SECRET;
    const SqliteStore = require('./auth/session-store')(session);
    use(
        session({
            store: new SqliteStore({
                client: db,
                expired: { clear: true, intervalMs: 15 * 60 * 1000 },
            }),
            secret,
            resave: false,
            saveUninitialized: false,
            rolling: false,
            cookie: {
                httpOnly: true,
                sameSite: 'lax',
                secure: env.COOKIE_SECURE === 'true',
                maxAge: 7 * 24 * 60 * 60 * 1000, // ~7 days
            },
        })
    );
    // Single global body parser, mounted BEFORE any router.
    use(express.json({ limit: '100kb' }));
    use(userMw.attachUser);
    mount('/', appAuthRouter);

    // Same-origin behind nginx, so no CORS middleware.
    mount('/auth', require('./routes/auth'));
    mount('/api/admin/auth', createAdminAuthRouter(app.locals));
    mount('/api', require('./routes/api'));
    mount('/api/jobs', require('./routes/jobs'));
    mount('/api/video', require('./routes/video'));
    mount('/api/analysis', require('./routes/analysis'));
    mount('/api/branding', require('./routes/branding'));
    mount('/api/backup', require('./routes/backup'));
    mount('/api/telegram', require('./routes/telegram'));
    mount('/util', require('./routes/util'));

    // OpenAPI docs (admin only): Swagger UI at /api/docs, spec at /api/docs.json.
    require('./openapi/docs').mountDocs(app, mount);

    // Liveness probe for the compose healthcheck.
    const health = express.Router();
    health.get('/', (req, res) => res.json({ status: 'ok' }));
    mount('/healthz', health);

    if (log && env.AUTH_ALLOW_DISCOVERY_OVERRIDE === '1') {
        log.warn(
            'auth: AUTH_ALLOW_DISCOVERY_OVERRIDE is enabled: OIDC discovery can be redirected; never use in production'
        );
    }
    return app;
}

module.exports = { createApp, DEV_FALLBACK_SECRET };
