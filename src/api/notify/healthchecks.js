/**
 * Healthchecks.io ping: the one alert this server cannot send itself is "I am
 * down". So it calls a ping URL every 5 minutes, and Healthchecks.io warns when
 * the calls stop. Works with hc-ping.com and with a self-hosted Healthchecks.
 *
 * The request goes through the SSRF guard of the source resolver, so a server on a
 * private address must be listed in ALLOW_PRIVATE_SOURCE_HOSTS.
 */
const { safeFetch, SsrfBlockedError } = require('../lib/resolvers/ssrf');
const { readNotifyConfig, LAST_PING_KEY } = require('./config');

const PING_EVERY_MS = 5 * 60 * 1000;
// The monitor ticks every 60 s with some jitter; without slack a ping slips to 6 minutes.
const SLACK_MS = 10 * 1000;

/** Returns { ok: true } or { ok: false, error }. Never throws; errors never contain the URL. */
async function sendPing(url, fetchImpl = safeFetch) {
    try {
        const res = await fetchImpl(url, {
            headers: { 'User-Agent': 'audiostreamlogger' },
            maxBytes: 1024,
            truncate: true,
        });
        // An unknown check is answered with 200 and "OK (not found)".
        if (/not found/i.test(await res.text()) || res.status === 404) {
            return { ok: false, error: 'Healthchecks does not know this ping URL' };
        }
        return res.ok ? { ok: true } : { ok: false, error: `Healthchecks: HTTP ${res.status}` };
    } catch (err) {
        if (err instanceof SsrfBlockedError) {
            return {
                ok: false,
                error: 'this address is private; add its host name to ALLOW_PRIVATE_SOURCE_HOSTS',
            };
        }
        // Only the messages of the guard itself ("timed out", "dns lookup failed") are known to be safe.
        const reason = err && err.name === 'FetchError' ? err.message : 'request failed';
        return { ok: false, error: `Healthchecks ping failed: ${reason}` };
    }
}

/** Ping when it is time. A failed ping is tried again on the next tick. */
async function pingIfDue({ db, now = Date.now, pingFetch }) {
    const { channels, lastPing } = readNotifyConfig(db);
    if (!channels.healthchecks.active) return null;
    const nowMs = now();
    const age = lastPing ? nowMs - Date.parse(lastPing.at) : NaN;
    if (lastPing && lastPing.ok && age >= 0 && age < PING_EVERY_MS - SLACK_MS) return null;
    const result = await sendPing(channels.healthchecks.fields.ping_url, pingFetch);
    savePing(db, nowMs, result);
    return result;
}

function savePing(db, nowMs, result) {
    db.prepare(
        'INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run(LAST_PING_KEY, JSON.stringify({ at: new Date(nowMs).toISOString(), ...result }));
}

module.exports = { sendPing, pingIfDue, savePing, PING_EVERY_MS };
