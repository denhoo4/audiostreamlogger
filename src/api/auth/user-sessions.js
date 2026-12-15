/**
 * Server-side sessions for frontend users (design §4.2). Opaque 32-byte token
 * in the `als_user` cookie; only sha256(token) is stored. Sliding expiry is
 * throttled to one write per 5 minutes per session and capped by an absolute
 * lifetime of 90 days (the maximum of the validated `sessionDays` setting).
 */
const crypto = require('node:crypto');

const SLIDE_THROTTLE_MS = 5 * 60 * 1000;
const ABSOLUTE_CAP_MS = 90 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function hashToken(token) {
    return crypto.createHash('sha256').update(String(token)).digest('hex');
}

/**
 * @param {object} opts
 * @param {import('node:sqlite').DatabaseSync} opts.db
 * @param {() => number} [opts.clock]
 * @param {() => number} [opts.getSessionDays] lifetime in days (default 30)
 */
function createUserSessions({ db, clock = Date.now, getSessionDays = () => 30 }) {
    function lifetimeMs() {
        const d = Number(getSessionDays());
        return (Number.isInteger(d) && d >= 1 && d <= 90 ? d : 30) * DAY_MS;
    }

    /** Create a session with a fresh token (never reuses an incoming one). */
    function createSession(userId, { ip = null, userAgent = null } = {}) {
        const token = crypto.randomBytes(32).toString('base64url');
        const now = clock();
        db.prepare(
            `INSERT INTO app_user_sessions
               (token_hash, user_id, created_at, last_seen_at, expires_at, ip, user_agent)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(
            hashToken(token),
            userId,
            now,
            now,
            now + lifetimeMs(),
            ip ? String(ip).slice(0, 64) : null,
            userAgent ? String(userAgent).slice(0, 200) : null
        );
        return { token, maxAgeMs: lifetimeMs() };
    }

    /**
     * Resolve a cookie token. Returns null when unknown/expired/not active;
     * otherwise {userId,email,name,tokenHash,extended,maxAgeMs}. `extended` is
     * true when the sliding window was moved (callers may refresh the cookie).
     */
    function lookup(token) {
        if (typeof token !== 'string' || token.length < 20 || token.length > 128) {
            return null;
        }
        const tokenHash = hashToken(token);
        const now = clock();
        const row = db
            .prepare(
                `SELECT s.user_id, s.created_at, s.last_seen_at, s.expires_at,
                        u.email, u.name, u.status
                   FROM app_user_sessions s
                   JOIN app_users u ON u.id = s.user_id
                  WHERE s.token_hash = ? AND s.expires_at > ?`
            )
            .get(tokenHash, now);
        if (!row) {
            return null;
        }
        if (row.status !== 'active') {
            db.prepare('DELETE FROM app_user_sessions WHERE token_hash = ?').run(tokenHash);
            return null;
        }
        let extended = false;
        if (now - row.last_seen_at > SLIDE_THROTTLE_MS) {
            const expiresAt = Math.min(now + lifetimeMs(), row.created_at + ABSOLUTE_CAP_MS);
            db.prepare(
                'UPDATE app_user_sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?'
            ).run(now, expiresAt, tokenHash);
            extended = true;
        }
        return {
            userId: row.user_id,
            email: row.email,
            name: row.name,
            tokenHash,
            extended,
            maxAgeMs: lifetimeMs(),
        };
    }

    /** Destroy one session by cookie token (idempotent). */
    function revoke(token) {
        if (typeof token !== 'string' || !token) {
            return 0;
        }
        return db
            .prepare('DELETE FROM app_user_sessions WHERE token_hash = ?')
            .run(hashToken(token)).changes;
    }

    /** Destroy every session of a user, optionally keeping one (by hash). */
    function revokeUser(userId, exceptTokenHash = null) {
        if (exceptTokenHash) {
            return db
                .prepare('DELETE FROM app_user_sessions WHERE user_id = ? AND token_hash != ?')
                .run(userId, exceptTokenHash).changes;
        }
        return db.prepare('DELETE FROM app_user_sessions WHERE user_id = ?').run(userId).changes;
    }

    /** Remove expired sessions and OIDC flows. */
    function sweep() {
        const now = clock();
        const s = db.prepare('DELETE FROM app_user_sessions WHERE expires_at <= ?').run(now);
        const f = db.prepare('DELETE FROM app_oidc_flows WHERE expires_at <= ?').run(now);
        return { sessions: s.changes, flows: f.changes };
    }

    return { createSession, lookup, revoke, revokeUser, sweep };
}

module.exports = {
    createUserSessions,
    hashToken,
    SLIDE_THROTTLE_MS,
    ABSOLUTE_CAP_MS,
};
