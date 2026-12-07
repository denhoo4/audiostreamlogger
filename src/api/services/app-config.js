/**
 * app_config scalar key/value data-access layer (design §1.3 / §1.4).
 *
 * getConfig(key)/setConfig(key, value) wrap the api write handle with per-key
 * validation on write: log_retention reuses the ported validateRetentionHours
 * (1..8760); the minute keys (recorder_minute) must be 0..59; output_retention_count
 * must parse to a positive integer. Values are stored as TEXT; the owning reader
 * re-validates defensively (NIT-5 — see parseOutputRetentionCount).
 */
const db = require('../db');
const {
    validateRetentionHours,
    parseOutputRetentionCount,
} = require('../lib/config-validate');

const {
    TELEGRAM_TOKEN_RE,
    TELEGRAM_CHAT_ID_RE,
    TELEGRAM_EVENT_KEYS,
} = require('../notify/config');
const MINUTE_KEYS = ['recorder_minute'];

class ConfigValidationError extends Error {
    constructor(key, error) {
        super(error);
        this.name = 'ConfigValidationError';
        this.field = key;
        this.error = error;
    }
}

/** Fetch a config value by key, or undefined if absent. */
function getConfig(key) {
    const row = db
        .prepare('SELECT value FROM app_config WHERE key = ?')
        .get(key);
    return row ? row.value : undefined;
}

/**
 * Validate `value` for `key` and upsert it. Throws ConfigValidationError on a
 * bad value. Returns the stored string value.
 */
function setConfig(key, value) {
    validateConfig(key, value);
    const stored = String(value);
    db.prepare(
        `INSERT INTO app_config (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(key, stored);
    return stored;
}

/** Per-key write validation. Throws ConfigValidationError on failure. */
function validateConfig(key, value) {
    const n = Number(value);

    if (key === 'log_retention') {
        const result = validateRetentionHours(n);
        if (!result.ok) {
            throw new ConfigValidationError(key, result.message);
        }
        return;
    }

    if (MINUTE_KEYS.includes(key)) {
        if (!Number.isInteger(n) || n < 0 || n > 59) {
            throw new ConfigValidationError(
                key,
                `${key} must be an integer between 0 and 59`
            );
        }
        return;
    }

    if (key === 'output_retention_count') {
        if (!Number.isInteger(n) || n < 1) {
            throw new ConfigValidationError(
                key,
                'output_retention_count must be a positive integer'
            );
        }
        return;
    }

    if (key === 'app_title') {
        if (typeof value !== 'string' || value.trim() === '') {
            throw new ConfigValidationError(
                key,
                'app_title must be a non-empty string'
            );
        }
        if (value.trim().length > 200) {
            throw new ConfigValidationError(
                key,
                'app_title must be at most 200 characters'
            );
        }
        return;
    }

    // default_stream_folder is the player's preselected stream folder; the empty
    // string means "no default". Folder existence is checked in the route against
    // the live streams table, keeping this validator DB-schema-agnostic — here we
    // only require a string value.
    if (key === 'default_stream_folder') {
        if (typeof value !== 'string') {
            throw new ConfigValidationError(
                key,
                'default_stream_folder must be a string'
            );
        }
        return;
    }

    // country_order is the explicit admin-chosen ordering of countries, stored as
    // a JSON string array of ISO alpha-2 codes. The route normalises the codes to
    // uppercase and JSON.stringifies them before calling setConfig, so here we only
    // validate that the stored string parses to an array whose every element is a
    // two-letter code. parseCountryOrder re-validates defensively on read.
    if (key === 'country_order') {
        let parsed;
        try {
            parsed = JSON.parse(value);
        } catch {
            throw new ConfigValidationError(
                key,
                'country_order must be a JSON array of ISO alpha-2 codes'
            );
        }
        if (
            !Array.isArray(parsed) ||
            !parsed.every((c) => typeof c === 'string' && /^[A-Za-z]{2}$/.test(c))
        ) {
            throw new ConfigValidationError(
                key,
                'country_order must be a JSON array of ISO alpha-2 codes'
            );
        }
        return;
    }

    // favicon_path / favicon_mime are written only by the api (after a validated
    // upload), so a non-empty string is the only constraint here.
    if (key === 'favicon_path' || key === 'favicon_mime') {
        if (typeof value !== 'string' || value.trim() === '') {
            throw new ConfigValidationError(key, `${key} must be a non-empty string`);
        }
        return;
    }

    // worker_last_heartbeat / worker_status / worker_current_job_id are
    // informational status rows written DIRECTLY by the worker over its own
    // handle (not through setConfig). The passthrough branches here accept any
    // string so a future api-side setConfig on these keys does not throw.
    if (
        key === 'worker_last_heartbeat' ||
        key === 'worker_status' ||
        key === 'worker_current_job_id'
    ) {
        if (typeof value !== 'string') {
            throw new ConfigValidationError(key, `${key} must be a string`);
        }
        return;
    }

    // Telegram notifier settings (notify/*). The bot token is a SECRET: it lives
    // only in app_config, is never returned by any GET and is not in
    // SAFE_CONFIG_KEYS (lib/backup.js), so it never reaches a JSON export.
    if (key === 'telegram_enabled') {
        if (value !== '0' && value !== '1') {
            throw new ConfigValidationError(key, 'telegram_enabled must be 0 or 1');
        }
        return;
    }
    if (key === 'telegram_bot_token') {
        if (typeof value !== 'string' || !TELEGRAM_TOKEN_RE.test(value)) {
            throw new ConfigValidationError(key, 'invalid Telegram bot token format');
        }
        return;
    }
    if (key === 'telegram_chat_id') {
        if (typeof value !== 'string' || !TELEGRAM_CHAT_ID_RE.test(value)) {
            throw new ConfigValidationError(
                key,
                'chat id must be a number (negative for groups)'
            );
        }
        return;
    }
    if (key === 'telegram_events') {
        let parsed;
        try {
            parsed = JSON.parse(value);
        } catch {
            parsed = null;
        }
        if (
            !parsed ||
            typeof parsed !== 'object' ||
            Array.isArray(parsed) ||
            !Object.entries(parsed).every(
                ([k, v]) => TELEGRAM_EVENT_KEYS.includes(k) && typeof v === 'boolean'
            )
        ) {
            throw new ConfigValidationError(
                key,
                'telegram_events must be a JSON object of known event booleans'
            );
        }
        return;
    }
    // recorder_last_heartbeat is written DIRECTLY by the recorder (like the
    // worker_* rows); passthrough so an api-side setConfig does not throw.
    if (key === 'recorder_last_heartbeat') {
        if (typeof value !== 'string') {
            throw new ConfigValidationError(key, `${key} must be a string`);
        }
        return;
    }
    throw new ConfigValidationError(key, `unknown config key: ${key}`);
}

/**
 * Parse the stored country_order value into a string[] of ISO alpha-2 codes.
 * Defensive (like parseOutputRetentionCount): returns [] when the key is absent
 * or the stored string is malformed/not an array of two-letter codes, so a
 * hand-edited app_config row can never crash the public read.
 */
function parseCountryOrder(value) {
    if (typeof value !== 'string') {
        return [];
    }
    let parsed;
    try {
        parsed = JSON.parse(value);
    } catch {
        return [];
    }
    if (
        !Array.isArray(parsed) ||
        !parsed.every((c) => typeof c === 'string' && /^[A-Za-z]{2}$/.test(c))
    ) {
        return [];
    }
    return parsed;
}

module.exports = {
    getConfig,
    setConfig,
    parseOutputRetentionCount,
    parseCountryOrder,
    ConfigValidationError,
};
