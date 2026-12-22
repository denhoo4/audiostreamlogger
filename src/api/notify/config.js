/**
 * Telegram notifier configuration stored in app_config. Pure helpers that take
 * a db handle, so the monitor, the routes and the tests share one reader.
 *
 * SECRET HANDLING: the bot token is returned by readTelegramConfig() for the
 * monitor/test-sender only. Anything that leaves the process must go through
 * publicView(), which exposes `token_set` and a 4-char hint, never the token.
 */
const TELEGRAM_TOKEN_RE = /^\d+:[A-Za-z0-9_-]{20,}$/;
const TELEGRAM_CHAT_ID_RE = /^-?\d+$/;
const TELEGRAM_EVENT_KEYS = [
    'stream_down',
    'source_failing',
    'hour_missing',
    'disk_high',
    'job_failed',
    'recorder_stale',
];

function defaultEvents() {
    return Object.fromEntries(TELEGRAM_EVENT_KEYS.map((k) => [k, true]));
}

function getRaw(db, key) {
    const row = db.prepare('SELECT value FROM app_config WHERE key = ?').get(key);
    return row ? row.value : undefined;
}

/** Parse the stored events JSON defensively; missing events default to on. */
function parseEvents(value) {
    const events = defaultEvents();
    if (typeof value !== 'string') {
        return events;
    }
    try {
        const parsed = JSON.parse(value);
        if (parsed && typeof parsed === 'object') {
            for (const k of TELEGRAM_EVENT_KEYS) {
                if (typeof parsed[k] === 'boolean') {
                    events[k] = parsed[k];
                }
            }
        }
    } catch {
        // malformed hand-edited row: fall back to defaults
    }
    return events;
}

/** Full config INCLUDING the secret token. Never serialise this to a client. */
function readTelegramConfig(db) {
    return {
        enabled: getRaw(db, 'telegram_enabled') === '1',
        token: getRaw(db, 'telegram_bot_token') || '',
        chatId: getRaw(db, 'telegram_chat_id') || '',
        events: parseEvents(getRaw(db, 'telegram_events')),
    };
}

/** The client-safe shape: configured flag + last 4 chars only. */
function publicView(cfg) {
    return {
        enabled: cfg.enabled,
        chat_id: cfg.chatId,
        token_set: Boolean(cfg.token),
        token_hint: cfg.token ? cfg.token.slice(-4) : '',
        events: cfg.events,
    };
}

function deleteKey(db, key) {
    db.prepare('DELETE FROM app_config WHERE key = ?').run(key);
}

module.exports = {
    TELEGRAM_TOKEN_RE,
    TELEGRAM_CHAT_ID_RE,
    TELEGRAM_EVENT_KEYS,
    defaultEvents,
    parseEvents,
    readTelegramConfig,
    publicView,
    deleteKey,
};
