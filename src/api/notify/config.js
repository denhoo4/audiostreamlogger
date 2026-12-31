/**
 * Settings of the notification center, stored in app_config. Pure helpers that
 * take a db handle, so the monitor, the routes and the tests share one reader.
 *
 * SECRET HANDLING: readNotifyConfig() returns the stored secrets, for the senders
 * only. Anything that leaves the process must go through publicView(), which
 * reports `set` and a 4-char hint for a secret, never the value. SECRET_KEYS is
 * also what the database download leaves out (routes/backup.js).
 */
const EVENT_KEYS = [
    'stream_down',
    'source_failing',
    'hour_missing',
    'disk_high',
    'job_failed',
    'recorder_stale',
];

const PUSHOVER_KEY_RE = /^[A-Za-z0-9]{30}$/;

function pingUrlError(value) {
    const msg = 'enter the full ping URL, for example https://hc-ping.com/your-uuid';
    let u;
    try {
        u = new URL(value);
    } catch {
        return msg;
    }
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.pathname === '/') {
        return msg;
    }
    if (/\/(start|fail|log|\d{1,3})\/?$/.test(u.pathname)) {
        return 'use the plain ping URL, without /start, /fail, /log or an exit status';
    }
    return null;
}
const matches = (re, error) => (value) => (re.test(value) ? null : error);

/** Every channel with its app_config keys. `check` returns an error text or null. */
const CHANNELS = {
    pushover: {
        enabledKey: 'pushover_enabled',
        fields: {
            user_key: {
                key: 'pushover_user_key',
                secret: true,
                check: matches(PUSHOVER_KEY_RE, 'a Pushover user key has 30 letters and digits'),
            },
            api_token: {
                key: 'pushover_api_token',
                secret: true,
                check: matches(PUSHOVER_KEY_RE, 'a Pushover API token has 30 letters and digits'),
            },
        },
    },
    telegram: {
        enabledKey: 'telegram_enabled',
        fields: {
            token: {
                key: 'telegram_bot_token',
                secret: true,
                check: matches(/^\d+:[A-Za-z0-9_-]{20,}$/, 'invalid Telegram bot token format'),
            },
            chat_id: {
                key: 'telegram_chat_id',
                secret: false,
                check: matches(/^-?\d+$/, 'chat id must be a number (negative for groups)'),
            },
        },
    },
    // Not a message channel: it is pinged while the logger is alive (healthchecks.js).
    healthchecks: {
        enabledKey: 'healthchecks_enabled',
        fields: {
            ping_url: { key: 'healthchecks_ping_url', secret: true, check: pingUrlError },
        },
    },
};
const MESSAGE_CHANNELS = ['pushover', 'telegram'];
const LAST_PING_KEY = 'healthchecks_last_ping';
const RULES_KEY = 'notify_rules';

const allFields = Object.values(CHANNELS).flatMap((c) => Object.values(c.fields));
const SECRET_KEYS = allFields.filter((f) => f.secret).map((f) => f.key);

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DEFAULT_QUIET = { enabled: false, start: '23:00', end: '08:00' };
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** Validate a (partial) rules object. Returns { field, error } or null. */
function rulesError(rules) {
    if (!isObject(rules)) return { field: 'rules', error: 'rules must be an object' };
    const { events, quiet, reminders } = rules;
    if (
        events !== undefined &&
        (!isObject(events) ||
            !Object.entries(events).every(([k, v]) => EVENT_KEYS.includes(k) && typeof v === 'boolean'))
    ) {
        return { field: 'events', error: 'events must be an object of known event booleans' };
    }
    if (quiet !== undefined) {
        if (!isObject(quiet) || (quiet.enabled !== undefined && typeof quiet.enabled !== 'boolean')) {
            return { field: 'quiet', error: 'quiet must have enabled, start and end' };
        }
        for (const k of ['start', 'end']) {
            if (quiet[k] !== undefined && (typeof quiet[k] !== 'string' || !TIME_RE.test(quiet[k]))) {
                return { field: `quiet_${k}`, error: 'enter a time as HH:MM' };
            }
        }
    }
    if (reminders !== undefined && typeof reminders !== 'boolean') {
        return { field: 'reminders', error: 'reminders must be a boolean' };
    }
    return null;
}

function parseJson(value) {
    if (typeof value !== 'string') return null;
    try {
        const parsed = JSON.parse(value);
        return isObject(parsed) ? parsed : null;
    } catch {
        return null; // malformed hand-edited row
    }
}

/** Validation for services/app-config.js: an error text, null when fine, undefined for a key of someone else. */
function configKeyError(key, value) {
    if (Object.values(CHANNELS).some((c) => c.enabledKey === key)) {
        return value === '0' || value === '1' ? null : `${key} must be 0 or 1`;
    }
    const field = allFields.find((f) => f.key === key);
    if (field) {
        return typeof value === 'string' ? field.check(value) : `${key} must be a string`;
    }
    if (key === RULES_KEY) {
        const err = rulesError(parseJson(value));
        return err ? err.error : null;
    }
    return undefined;
}

function getRaw(db, key) {
    const row = db.prepare('SELECT value FROM app_config WHERE key = ?').get(key);
    return row ? row.value : undefined;
}
function deleteKey(db, key) {
    db.prepare('DELETE FROM app_config WHERE key = ?').run(key);
}

function readChannel(db, id) {
    const def = CHANNELS[id];
    const fields = {};
    for (const [name, f] of Object.entries(def.fields)) {
        fields[name] = getRaw(db, f.key) || '';
    }
    const configured = Object.values(fields).every(Boolean);
    const enabled = getRaw(db, def.enabledKey) === '1';
    return { enabled, configured, active: enabled && configured, fields };
}

function readRules(db) {
    // Installs from before the notification center have only `telegram_events`.
    const stored = parseJson(getRaw(db, RULES_KEY)) || { events: parseJson(getRaw(db, 'telegram_events')) };
    const events = isObject(stored.events) ? stored.events : {};
    const quiet = { ...DEFAULT_QUIET };
    if (isObject(stored.quiet) && !rulesError({ quiet: stored.quiet })) {
        Object.assign(quiet, stored.quiet);
    }
    return {
        events: Object.fromEntries(EVENT_KEYS.map((k) => [k, events[k] !== false])),
        quiet,
        reminders: stored.reminders !== false,
    };
}

/** Full settings INCLUDING the secrets. Never serialise this to a client. */
function readNotifyConfig(db) {
    return {
        channels: Object.fromEntries(Object.keys(CHANNELS).map((id) => [id, readChannel(db, id)])),
        rules: readRules(db),
        lastPing: parseJson(getRaw(db, LAST_PING_KEY)),
    };
}

/** The client-safe shape: for a secret only whether it is set and its last 4 characters. */
function publicView(cfg) {
    const channels = {};
    for (const [id, c] of Object.entries(cfg.channels)) {
        const fields = {};
        for (const [name, value] of Object.entries(c.fields)) {
            fields[name] = CHANNELS[id].fields[name].secret
                ? { set: Boolean(value), hint: value.slice(-4) }
                : { set: Boolean(value), value };
        }
        channels[id] = { enabled: c.enabled, configured: c.configured, fields };
    }
    channels.healthchecks.last_ping = cfg.lastPing;
    return { channels, rules: cfg.rules };
}

/** True when `date` (local time of the container) falls in the quiet hours. */
function isQuiet(quiet, date) {
    if (!quiet.enabled || quiet.start === quiet.end) return false;
    const now = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
    return quiet.start < quiet.end
        ? now >= quiet.start && now < quiet.end
        : now >= quiet.start || now < quiet.end;
}

module.exports = {
    EVENT_KEYS,
    CHANNELS,
    MESSAGE_CHANNELS,
    SECRET_KEYS,
    LAST_PING_KEY,
    RULES_KEY,
    rulesError,
    configKeyError,
    readNotifyConfig,
    publicView,
    deleteKey,
    isQuiet,
};
