/**
 * Per-stream resolver state (streams.resolver_state, JSON, written only by the
 * recorder). It records which strategy/mode applies and when it was last
 * verified, plus the consecutive-failure counter that drives backoff alerts.
 * It NEVER holds a tokenised URL; `tokenlessUrl` is a URL without any token.
 * `src` ties the state to the URL + kind it was computed for, so editing the
 * stream URL invalidates the cache.
 * KEEP IN SYNC with src/recorder/resolvers/state.js (parity test).
 */
const crypto = require('node:crypto');

const STATE_VERSION = 1;
const DAY_MS = 24 * 60 * 60 * 1000;

function srcKey(url, kind) {
    return crypto.createHash('sha256').update(`${kind || 'audio'}\n${url}`).digest('hex').slice(0, 16);
}

/** Accepts the DB text or an object; returns a plain state object or null. */
function parseState(raw) {
    let v = raw;
    if (typeof raw === 'string') {
        if (raw === '') return null;
        try {
            v = JSON.parse(raw);
        } catch {
            return null;
        }
    }
    return v && typeof v === 'object' && v.v === STATE_VERSION ? v : null;
}

/** The cached state when it belongs to this URL+kind, else null. */
function stateFor(state, item) {
    const s = parseState(state);
    return s && s.src === srcKey(item.url, item.kind) ? s : null;
}

const isFresh = (iso, now) => {
    const t = Date.parse(iso || '');
    return Number.isFinite(t) && now - t < DAY_MS && now >= t;
};

/**
 * @param {object|null} prev   previous state (any src)
 * @param {object} outcome     { src, strategy, mode, tokenised, tokenlessUrl?, selector?, tokenlessChecked?:boolean }
 * @param {number} now         epoch ms
 */
function nextState(prev, outcome, now) {
    const old = prev && prev.src === outcome.src ? prev : null;
    const iso = new Date(now).toISOString();
    const next = {
        v: STATE_VERSION,
        src: outcome.src,
        strategy: outcome.strategy,
        mode: outcome.mode,
        tokenised: Boolean(outcome.tokenised),
        verifiedAt: iso,
        tokenlessCheckedAt: outcome.tokenlessChecked ? iso : (old && old.tokenlessCheckedAt) || iso,
        failures: (old && old.failures) || 0,
    };
    if (outcome.tokenlessUrl) next.tokenlessUrl = outcome.tokenlessUrl;
    if (outcome.selector) next.selector = outcome.selector;
    else if (old && old.selector && old.strategy === outcome.strategy) next.selector = old.selector;
    if (old && old.lastFailureAt) next.lastFailureAt = old.lastFailureAt;
    if (old && old.lastError) next.lastError = old.lastError;
    return next;
}

/** One more failed attempt; drops the cached stable URL so the next attempt re-resolves. */
function withFailure(prev, item, errorText, now) {
    const base = stateFor(prev, item) || parseState(prev) || { v: STATE_VERSION, src: srcKey(item.url, item.kind) };
    const { tokenlessUrl, ...rest } = base;
    return {
        ...rest,
        failures: (base.failures || 0) + 1,
        lastFailureAt: new Date(now).toISOString(),
        lastError: String(errorText || 'failed').slice(0, 200),
    };
}
/** A healthy run: counter back to 0. Returns null when nothing changes. */
function withHealthy(prev) {
    const s = parseState(prev);
    if (!s || (!s.failures && !s.lastError)) return null;
    const { lastFailureAt, lastError, ...rest } = s;
    return { ...rest, failures: 0 };
}
/** Drop only the cached stable URL (ffmpeg failed on a tokenless/cached URL). */
function withoutCache(prev) {
    const s = parseState(prev);
    if (!s || !s.tokenlessUrl) return null;
    const { tokenlessUrl, ...rest } = s;
    return rest;
}

module.exports = { STATE_VERSION, DAY_MS, srcKey, parseState, stateFor, isFresh, nextState, withFailure, withHealthy, withoutCache };
