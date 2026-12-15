/**
 * Middleware for frontend-user auth (design §4.3): attachUser, requireUser and
 * originGuard, plus cookie helpers. Factory over the injected session store
 * and auth config so nothing here touches the production DB at import time.
 */
const log = require('../lib/log');

const USER_COOKIE = 'als_user';
const OIDC_COOKIE = 'als_oidc';

/** Strict minimal Cookie header parser (first value wins, no decoding errors). */
function parseCookies(header) {
    const out = Object.create(null);
    if (typeof header !== 'string' || !header) {
        return out;
    }
    for (const part of header.split(';')) {
        const i = part.indexOf('=');
        if (i < 1) {
            continue;
        }
        const name = part.slice(0, i).trim();
        let value = part.slice(i + 1).trim();
        if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
            value = value.slice(1, -1);
        }
        if (!(name in out)) {
            out[name] = value;
        }
    }
    return out;
}

function createUserMiddleware({ sessions, authConfig }) {
    /** Secure iff the configured base URL is https (else the proxied scheme). */
    function cookieSecure(req) {
        const base = authConfig.getBaseUrl();
        if (base) {
            return base.startsWith('https://');
        }
        return !!req.secure;
    }

    function setSessionCookie(req, res, token, maxAgeMs) {
        res.cookie(USER_COOKIE, token, {
            httpOnly: true,
            sameSite: 'lax',
            secure: cookieSecure(req),
            path: '/',
            maxAge: maxAgeMs,
        });
    }

    function clearSessionCookie(req, res) {
        res.clearCookie(USER_COOKIE, {
            httpOnly: true,
            sameSite: 'lax',
            secure: cookieSecure(req),
            path: '/',
        });
    }

    /** Resolve the als_user cookie to req.appUser (or null). Never throws. */
    function attachUser(req, res, next) {
        req.appUser = null;
        const token = parseCookies(req.headers.cookie)[USER_COOKIE];
        if (token) {
            try {
                const s = sessions.lookup(token);
                if (s) {
                    req.appUser = {
                        id: s.userId,
                        email: s.email,
                        name: s.name,
                        tokenHash: s.tokenHash,
                        token,
                    };
                    if (s.extended) {
                        setSessionCookie(req, res, token, s.maxAgeMs);
                    }
                }
            } catch (err) {
                log.error('auth: user session lookup failed:', err.message);
            }
        }
        next();
    }

    function originOf(value) {
        try {
            return new URL(value).origin;
        } catch {
            return null;
        }
    }

    /** CSRF second layer: JSON-only bodies + Origin (or Referer) allow-list. */
    function originGuard(req, res, next) {
        if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
            return next();
        }
        const hasBody =
            Number(req.headers['content-length'] || 0) > 0 ||
            req.headers['transfer-encoding'] !== undefined;
        if (hasBody && !req.is('application/json')) {
            return res.status(415).json({ error: 'unsupported_media_type' });
        }
        const origin =
            (req.headers.origin && req.headers.origin !== 'null' ? req.headers.origin : null) ||
            (req.headers.referer ? originOf(req.headers.referer) : null);
        const given = origin ? originOf(origin) : null;
        const allowed = new Set();
        const base = authConfig.getBaseUrl();
        if (base) {
            allowed.add(base);
        }
        // req.host honours X-Forwarded-Host when trust proxy is on.
        allowed.add(`${req.protocol}://${req.host}`);
        if (!given || !allowed.has(given)) {
            return res.status(403).json({ error: 'bad_origin' });
        }
        return next();
    }

    return {
        attachUser,
        originGuard,
        setSessionCookie,
        clearSessionCookie,
        cookieSecure,
    };
}

module.exports = { createUserMiddleware, parseCookies, USER_COOKIE, OIDC_COOKIE };
