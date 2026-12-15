/**
 * Frontend-user auth routes (design §2.2). Mounted by app.js at the root
 * because it serves both /auth/app/* and the internal nginx subrequest target.
 */
const express = require('express');
const log = require('../lib/log');
const { parseCookies, USER_COOKIE } = require('../auth/user-middleware');

/**
 * @param {object} deps
 * @param {ReturnType<import('../auth/user-sessions').createUserSessions>} deps.sessions
 * @param {ReturnType<import('../services/auth-config').createAuthConfig>} deps.authConfig
 */
function createAppAuthRouter({ sessions, authConfig }) {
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

module.exports = { createAppAuthRouter };
