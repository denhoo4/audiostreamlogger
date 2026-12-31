/** Pushover client (https://pushover.net/api). The keys are redacted from every error. */
const { defaultHttpClient, isTemporary } = require('./http');

const API_URL = 'https://api.pushover.net/1/messages.json';
const MAX_MESSAGE = 1024;
const MAX_TITLE = 250;
/** Shown on the phone, but without sound or vibration. */
const PRIORITY_SILENT = -1;

const clip = (text, max) => {
    const chars = [...text];
    return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
};

/** Returns { ok: true } or { ok: false, error, temporary }. Never throws. */
async function sendPushover({ userKey, apiToken, title, text, silent = false, httpClient = defaultHttpClient }) {
    const redact = (s) => String(s).split(userKey).join('[key]').split(apiToken).join('[token]');
    const body = { token: apiToken, user: userKey, message: clip(text, MAX_MESSAGE) };
    if (title) body.title = clip(title, MAX_TITLE);
    if (silent) body.priority = PRIORITY_SILENT;
    try {
        const res = await httpClient.post(API_URL, body);
        if (res.ok) return { ok: true };
        const errors = res.body && Array.isArray(res.body.errors) ? res.body.errors.join(', ') : '';
        return {
            ok: false,
            error: redact(`Pushover: ${errors || `HTTP ${res.status}`}`),
            temporary: isTemporary(res.status),
        };
    } catch (err) {
        return { ok: false, error: redact(`Pushover request failed: ${err && err.message}`), temporary: true };
    }
}

module.exports = { sendPushover, API_URL };
