/** Shared HTTP client of the message channels; injectable, so tests never touch the network. */
const TIMEOUT_MS = 10000;

/** post(url, body) -> { ok, status, body }: global fetch with a hard timeout. */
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

/** A rejected message (4xx) stays rejected; an outage or a rate limit may pass. */
const isTemporary = (status) => !(status >= 400 && status < 500) || status === 429;

module.exports = { defaultHttpClient, isTemporary };
