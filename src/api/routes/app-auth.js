/**
 * Frontend-user auth routes (design §2.2). Mounted by app.js at the root
 * because it serves both /auth/app/* and the internal nginx subrequest target.
 */
const express = require('express');
const crypto = require('node:crypto');
const log = require('../lib/log');
const { parseCookies, USER_COOKIE, OIDC_COOKIE } = require('../auth/user-middleware');
const { normalizeEmail } = require('../auth/email');
const { sanitizeNext } = require('../auth/next');
const { validateUserPassword } = require('../auth/password');

const DEFAULT_TITLE = 'Dé radiologger';
const PROVIDER_LABELS = { google: 'Google', microsoft: 'Microsoft' };

const noStore = (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Short non-reversible tag for logs: never log the email text itself.
const tag = (v) => crypto.createHash('sha256').update(String(v)).digest('hex').slice(0, 8);

/** Always require a user session, independent of the master switch. */
function requireSession(req, res, next) {
    if (!req.appUser) {
        return res.status(401).json({ error: 'login_required' });
    }
    return next();
}

/**
 * nginx auth_request target. Mounted BEFORE the admin session middleware so
 * audio subrequests never touch the admin session store.
 */
function createInternalRouter({ sessions, authConfig }) {
    const router = express.Router();

    // GET /internal/auth/check — nginx auth_request target (class: internal).
    // 204 when the switch is off or the cookie maps to an active user; else 401.
    // Never reachable from outside: nginx answers 404 for /internal/.
    router.get('/internal/auth/check', (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            if (!authConfig.isLoginRequired()) {
                return res.status(204).end();
            }
            const token = parseCookies(req.headers.cookie)[USER_COOKIE];
            const s = token ? sessions.lookup(token) : null;
            return res.status(s ? 204 : 401).end();
        } catch (err) {
            // nginx fails closed on a 5xx.
            log.error('auth: internal check failed:', err.message);
            return res.status(500).end();
        }
    });

    return router;
}

/**
 * @param {object} deps
 * @param {ReturnType<import('../auth/user-sessions').createUserSessions>} deps.sessions
 * @param {ReturnType<import('../services/auth-config').createAuthConfig>} deps.authConfig
 * @param {ReturnType<import('../auth/user-service').createUserService>} deps.users
 * @param {ReturnType<import('../auth/rate-limit').createRateLimiter>} deps.limiter
 * @param {ReturnType<import('../auth/user-middleware').createUserMiddleware>} deps.userMw
 * @param {ReturnType<import('../auth/oidc').createOidc>} deps.oidc
 */
function createAppAuthRouter({ db, sessions, authConfig, users, limiter, userMw, oidc }) {
    const router = express.Router();

    // GET /auth/app/config — login page bootstrap (public).
    router.get('/auth/app/config', noStore, (req, res) => {
        try {
            const row = db.prepare("SELECT value FROM app_config WHERE key = 'app_title'").get();
            const providers = ['google', 'microsoft']
                .filter((id) => authConfig.isProviderUsable(id))
                .map((id) => ({ id, label: PROVIDER_LABELS[id] }));
            res.json({
                loginRequired: authConfig.isLoginRequired(),
                title: row ? row.value : DEFAULT_TITLE,
                localEnabled: true,
                providers,
            });
        } catch (err) {
            log.error('auth: app config failed:', err.message);
            res.status(500).json({ error: 'internal error' });
        }
    });

    // GET /auth/app/me — always 200: who am I and is login required.
    router.get('/auth/app/me', noStore, (req, res) => {
        try {
            const loginRequired = authConfig.isLoginRequired();
            if (!req.appUser) {
                return res.json({ authenticated: false, loginRequired });
            }
            const row = db
                .prepare('SELECT password_hash FROM app_users WHERE id = ?')
                .get(req.appUser.id);
            return res.json({
                authenticated: true,
                loginRequired,
                user: {
                    email: req.appUser.email,
                    name: req.appUser.name || null,
                    hasPassword: !!(row && row.password_hash),
                },
            });
        } catch (err) {
            log.error('auth: me failed:', err.message);
            return res.status(500).json({ error: 'internal error' });
        }
    });

    // POST /auth/app/login — local email + password.
    router.post('/auth/app/login', noStore, userMw.originGuard, async (req, res) => {
        const body = req.body || {};
        const { email, password } = body;
        if (
            typeof email !== 'string' || email.length === 0 || email.length > 254 ||
            typeof password !== 'string' || password.length < 1 || password.length > 128
        ) {
            return res.status(400).json({ error: 'invalid_request' });
        }
        const ip = req.ip || 'unknown';
        const key = normalizeEmail(email) || `raw:${tag(email)}`;
        try {
            const gate = limiter.checkLogin({ ip, email: key });
            if (!gate.allowed) {
                res.set('Retry-After', String(gate.retryAfterSeconds));
                return res
                    .status(429)
                    .json({ error: 'too_many_attempts', retryAfterSeconds: gate.retryAfterSeconds });
            }
            if (gate.delayMs) {
                await sleep(gate.delayMs);
            }
            const r = await users.verifyLocal(email, password);
            if (r.result === 'invalid') {
                limiter.recordLoginFailure({ ip, email: key });
                log.warn(`auth: local login failed ip=${ip} email#${tag(key)}`);
                return res.status(401).json({ error: 'invalid_credentials' });
            }
            if (r.result === 'disabled') {
                log.warn(`auth: local login refused userId=${r.user.id} status=${r.user.status}`);
                return res.status(403).json({ error: 'account_disabled' });
            }
            // Fixation: never reuse an incoming cookie; drop its row.
            if (req.appUser) {
                sessions.revoke(req.appUser.token);
            }
            const s = sessions.createSession(r.user.id, {
                ip,
                userAgent: req.get('user-agent'),
            });
            users.touchLogin(r.user.id);
            limiter.recordLoginSuccess({ ip, email: key });
            userMw.setSessionCookie(req, res, s.token, s.maxAgeMs);
            log.info(`auth: user login ok userId=${r.user.id} method=local`);
            return res.json({ ok: true, next: sanitizeNext(body.next) });
        } catch (err) {
            log.error('auth: local login error:', err.message);
            return res.status(500).json({ error: 'internal error' });
        }
    });

    // POST /auth/app/logout — idempotent.
    router.post('/auth/app/logout', noStore, userMw.originGuard, (req, res) => {
        try {
            if (req.appUser) {
                sessions.revoke(req.appUser.token);
            }
            userMw.clearSessionCookie(req, res);
            return res.json({ ok: true });
        } catch (err) {
            log.error('auth: logout error:', err.message);
            return res.status(500).json({ error: 'internal error' });
        }
    });

    // POST /auth/app/change-password — own password (class: user session).
    router.post(
        '/auth/app/change-password',
        noStore,
        requireSession,
        userMw.originGuard,
        async (req, res) => {
            const { current, new: next } = req.body || {};
            if (typeof current !== 'string' || typeof next !== 'string' || current.length > 128) {
                return res.status(400).json({ error: 'invalid_request' });
            }
            const lim = limiter.consume('chpw', req.appUser.email, 10);
            if (!lim.allowed) {
                res.set('Retry-After', String(lim.retryAfterSeconds));
                return res
                    .status(429)
                    .json({ error: 'too_many_attempts', retryAfterSeconds: lim.retryAfterSeconds });
            }
            const bad = validateUserPassword(next);
            if (bad) {
                return res.status(400).json({ error: bad });
            }
            try {
                await users.changeOwnPassword(req.appUser.id, current, next, req.appUser.tokenHash);
                log.info(`auth: user password changed userId=${req.appUser.id}`);
                return res.json({ ok: true });
            } catch (err) {
                if (err.code === 'invalid_credentials' || err.code === 'no_password') {
                    return res.status(400).json({ error: err.code });
                }
                if (err.code) {
                    return res.status(400).json({ error: err.code });
                }
                log.error('auth: change-password error:', err.message);
                return res.status(500).json({ error: 'internal error' });
            }
        }
    );

    const OIDC_PATH = '/auth/app/oidc/';
    const loginUrl = (status) => `/login?status=${status}`;
    const binderCookieOpts = (req) => ({
        httpOnly: true,
        sameSite: 'lax',
        secure: userMw.cookieSecure(req),
        path: OIDC_PATH,
    });

    // GET /auth/app/oidc/:provider/start — begin the authorization-code flow.
    router.get('/auth/app/oidc/:provider/start', noStore, async (req, res) => {
        const ip = req.ip || 'unknown';
        if (!limiter.consume('oidcstart', ip, 60).allowed) {
            return res.redirect(302, loginUrl('error'));
        }
        try {
            const next = typeof req.query.next === 'string' ? req.query.next : '/';
            const started = await oidc.start(req.params.provider, next);
            if (!started) {
                return res.redirect(302, loginUrl('error'));
            }
            res.cookie(OIDC_COOKIE, started.binder, { ...binderCookieOpts(req), maxAge: 10 * 60 * 1000 });
            return res.redirect(302, started.location);
        } catch (err) {
            log.error(`auth: oidc start failed provider=${String(req.params.provider).slice(0, 20)} class=${err.code || err.name}`);
            return res.redirect(302, loginUrl('error'));
        }
    });

    // GET /auth/app/oidc/:provider/callback — finish the flow.
    router.get('/auth/app/oidc/:provider/callback', noStore, async (req, res) => {
        const ip = req.ip || 'unknown';
        const provider = String(req.params.provider);
        res.clearCookie(OIDC_COOKIE, binderCookieOpts(req));
        if (!limiter.check('oidccbfail', ip, 30).allowed) {
            return res.redirect(302, loginUrl('error'));
        }
        const binder = parseCookies(req.headers.cookie)[OIDC_COOKIE];
        const r = await oidc.callback(
            provider,
            { code: req.query.code, state: req.query.state, error: req.query.error },
            binder
        );
        if (r.status === 'active') {
            try {
                if (req.appUser) {
                    sessions.revoke(req.appUser.token);
                }
                const s = sessions.createSession(r.user.id, { ip, userAgent: req.get('user-agent') });
                userMw.setSessionCookie(req, res, s.token, s.maxAgeMs);
                log.info(`auth: user login ok userId=${r.user.id} method=${provider}`);
                return res.redirect(302, r.next);
            } catch (err) {
                log.error('auth: oidc session creation failed:', err.message);
                return res.redirect(302, loginUrl('error'));
            }
        }
        if (r.status === 'error') {
            limiter.consume('oidccbfail', ip, 30);
        }
        const known = ['pending', 'blocked', 'not_allowed'];
        return res.redirect(302, loginUrl(known.includes(r.status) ? r.status : 'error'));
    });

    return router;
}

module.exports = { createAppAuthRouter, createInternalRouter };
