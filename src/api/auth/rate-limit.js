/**
 * In-memory rate limiting for the frontend-user auth endpoints (design §4.6).
 * Per api process; resets on restart (accepted). Fixed windows, injected clock.
 *
 *  - generic buckets: consume(name, key, limit, windowMs)
 *  - local login: IP failures, a hard lock per (email, IP) pair, and a
 *    per-email counter across all IPs that only DELAYS (never rejects), so a
 *    third party cannot lock the real user out from another IP.
 */
const MAX_KEYS = 10000;
const WINDOW_MS = 15 * 60 * 1000;
const IP_FAILURE_LIMIT = 20;
const PAIR_FAILURE_LIMIT = 5;
const EMAIL_DELAY_THRESHOLD = 30;
const EMAIL_DELAY_MS = 1000;

function createRateLimiter({ clock = Date.now } = {}) {
    const buckets = new Map();

    function purge(now) {
        for (const [k, v] of buckets) {
            if (v.resetAt <= now) {
                buckets.delete(k);
            }
        }
    }

    function entry(key, windowMs) {
        const now = clock();
        let e = buckets.get(key);
        if (e && e.resetAt <= now) {
            buckets.delete(key);
            e = undefined;
        }
        if (!e) {
            if (buckets.size >= MAX_KEYS) {
                purge(now);
                if (buckets.size >= MAX_KEYS) {
                    // Oldest-first eviction keeps memory bounded under attack.
                    buckets.delete(buckets.keys().next().value);
                }
            }
            e = { count: 0, resetAt: now + windowMs };
            buckets.set(key, e);
        }
        return e;
    }

    function peek(key) {
        const e = buckets.get(key);
        if (!e || e.resetAt <= clock()) {
            return { count: 0, retryAfterSeconds: 0 };
        }
        return {
            count: e.count,
            retryAfterSeconds: Math.max(1, Math.ceil((e.resetAt - clock()) / 1000)),
        };
    }

    /** Count one event; allowed=false once `limit` is exceeded in the window. */
    function consume(name, key, limit, windowMs = WINDOW_MS) {
        const e = entry(`${name}:${key}`, windowMs);
        e.count += 1;
        return {
            allowed: e.count <= limit,
            retryAfterSeconds: Math.max(1, Math.ceil((e.resetAt - clock()) / 1000)),
        };
    }

    /** Non-counting check: has `name:key` already used up `limit` events? */
    function check(name, key, limit) {
        const st = peek(`${name}:${key}`);
        return { allowed: st.count < limit, retryAfterSeconds: st.retryAfterSeconds };
    }

    /** Pre-check for the local login (before hashing anything). */
    function checkLogin({ ip, email }) {
        const ipState = peek(`loginip:${ip}`);
        if (ipState.count >= IP_FAILURE_LIMIT) {
            return { allowed: false, retryAfterSeconds: ipState.retryAfterSeconds, delayMs: 0 };
        }
        const pair = peek(`loginpair:${email}|${ip}`);
        if (pair.count >= PAIR_FAILURE_LIMIT) {
            return { allowed: false, retryAfterSeconds: pair.retryAfterSeconds, delayMs: 0 };
        }
        const em = peek(`loginemail:${email}`);
        return {
            allowed: true,
            retryAfterSeconds: 0,
            delayMs: em.count >= EMAIL_DELAY_THRESHOLD ? EMAIL_DELAY_MS : 0,
        };
    }

    function recordLoginFailure({ ip, email }) {
        entry(`loginip:${ip}`, WINDOW_MS).count += 1;
        entry(`loginpair:${email}|${ip}`, WINDOW_MS).count += 1;
        entry(`loginemail:${email}`, WINDOW_MS).count += 1;
    }

    /** Success clears the (email, IP) pair and the email counter. */
    function recordLoginSuccess({ ip, email }) {
        buckets.delete(`loginpair:${email}|${ip}`);
        buckets.delete(`loginemail:${email}`);
    }

    /** Admin password reset: forget every bucket that mentions this email. */
    function clearEmail(email) {
        buckets.delete(`loginemail:${email}`);
        for (const k of [...buckets.keys()]) {
            if (k.startsWith(`loginpair:${email}|`)) {
                buckets.delete(k);
            }
        }
    }

    return {
        consume,
        check,
        checkLogin,
        recordLoginFailure,
        recordLoginSuccess,
        clearEmail,
        size: () => buckets.size,
    };
}

module.exports = {
    createRateLimiter,
    WINDOW_MS,
    IP_FAILURE_LIMIT,
    PAIR_FAILURE_LIMIT,
    EMAIL_DELAY_THRESHOLD,
    EMAIL_DELAY_MS,
    MAX_KEYS,
};
