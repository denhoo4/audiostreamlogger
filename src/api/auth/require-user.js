/**
 * requireUser: gate for the player routes (GET /api/settings, GET
 * /api/settings2, POST /util/selection-export). Per route, not global, so the
 * route-classification test stays meaningful and public routes stay explicit.
 *
 * Open while the master switch `auth_require_login` is off. Otherwise needs
 * `req.appUser`, which attachUser (app.js) sets from the `als_user` cookie.
 * Reads the switch through the shared db module (lazily, so existing router
 * tests that stub `../db` keep working); when attachUser is not mounted and the
 * switch is on the request is rejected: this fails closed.
 */
const log = require('../lib/log');

function loginRequired() {
    const db = require('../db');
    const row = db
        .prepare("SELECT value FROM app_config WHERE key = 'auth_require_login'")
        .get();
    return !!row && row.value === 'true';
}

function requireUser(req, res, next) {
    let required;
    try {
        required = loginRequired();
    } catch (err) {
        log.error('auth: reading login switch failed:', err.message);
        return res.status(500).json({ error: 'internal error' });
    }
    if (!required || req.appUser) {
        return next();
    }
    return res.status(401).json({ error: 'login_required' });
}

module.exports = { requireUser };
