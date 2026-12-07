/**
 * Send-only Telegram Bot API client.
 *
 * HARD RULE: this app only ever calls `sendMessage`. It must NEVER poll for
 * updates or register a webhook: the same bot token is used by another program
 * that polls for its own updates, and either would steal or break that
 * program's messages. A source-grep test (telegram-no-polling.test.js) enforces
 * this.
 *
 * The HTTP client is injectable (`httpClient.post(url, body) -> {ok,status,body}`)
 * so tests never touch the network. The token is redacted from every error.
 */
const API_BASE = 'https://api.telegram.org';
const TIMEOUT_MS = 10000;

/** Default client: global fetch over HTTPS with a hard timeout. */
const defaultHttpClient = {
    async post(url, body) {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        let parsed = null;
        try {
            parsed = await res.json();
        } catch {
            // non-JSON body
        }
        return { ok: res.ok, status: res.status, body: parsed };
    },
};

/** Strip the token (and any /bot<token>/ path) from a message. */
function redact(text, token) {
    let out = String(text);
    if (token) {
        out = out.split(token).join('[token]');
    }
    return out.replace(/\/bot[^/\s]+\//g, '/bot[token]/');
}

/**
 * Send one text message. Returns {ok:true} or {ok:false, error} (error is
 * redacted and safe to log or show to the admin). Never throws.
 */
async function sendTelegram({ token, chatId, text, httpClient = defaultHttpClient }) {
    if (!token || !chatId) {
        return { ok: false, error: 'bot token and chat id are required' };
    }
    const url = `${API_BASE}/bot${token}/sendMessage`;
    try {
        const res = await httpClient.post(url, { chat_id: chatId, text });
        if (res && res.ok) {
            return { ok: true };
        }
        const detail =
            res && res.body && typeof res.body.description === 'string'
                ? res.body.description
                : `HTTP ${res ? res.status : '?'}`;
        return { ok: false, error: redact(`Telegram: ${detail}`, token) };
    } catch (err) {
        return {
            ok: false,
            error: redact(`Telegram request failed: ${err && err.message}`, token),
        };
    }
}

module.exports = { sendTelegram, redact, defaultHttpClient, API_BASE };
