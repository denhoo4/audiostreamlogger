/**
 * /api/notifications: the notification center of the admin screen.
 *
 * Secrets are write-only: GET reports `set` + the last 4 characters (`hint`), never
 * the value. In a channel update a field that is left out keeps its stored value and
 * an empty string clears it. The test route sends one message (or one ping) and may
 * use values that are not saved yet.
 */
const express = require('express');
const router = express.Router();
const db = require('../db');
const { requireAuth } = require('../auth/middleware');
const { setConfig } = require('../services/app-config');
const {
    CHANNELS,
    RULES_KEY,
    LAST_PING_KEY,
    rulesError,
    readNotifyConfig,
    publicView,
    deleteKey,
} = require('../notify/config');
const { defaultHttpClient } = require('../notify/http');
const { recent, SENDERS } = require('../notify/outbox');
const { sendPing, savePing } = require('../notify/healthchecks');
const { messages } = require('../notify/messages');

// Injectable for tests (they swap these for fakes).
router.deps = { httpClient: defaultHttpClient, pingFetch: undefined };

const LABELS = { pushover: 'Pushover', telegram: 'Telegram', healthchecks: 'Healthchecks' };
const bad = (res, field, error) => res.status(400).json({ error, field });

/** Wrap a handler: only an unexpected error ends here, and only its message is logged. */
const guarded = (what, handler) => async (req, res) => {
    try {
        await handler(req, res);
    } catch (err) {
        console.error(`Error ${what}:`, err.message);
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

function knownChannel(req, res, next) {
    if (!Object.hasOwn(CHANNELS, req.params.id)) {
        return res.status(404).json({ error: 'unknown channel' });
    }
    return next();
}

/** The `fields` of a request, trimmed and checked. Answers the 400 itself and returns null. */
function readFields(req, res) {
    const fields = (req.body || {}).fields ?? {};
    const known = CHANNELS[req.params.id].fields;
    if (typeof fields !== 'object' || Array.isArray(fields)) {
        bad(res, 'fields', 'fields must be an object');
        return null;
    }
    const out = {};
    for (const [name, value] of Object.entries(fields)) {
        if (!Object.hasOwn(known, name) || typeof value !== 'string') {
            bad(res, 'fields', 'fields must be known text fields');
            return null;
        }
        out[name] = value.trim();
        const error = out[name] === '' ? null : known[name].check(out[name]);
        if (error) {
            bad(res, name, error);
            return null;
        }
    }
    return out;
}

function inTransaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
        work();
        db.exec('COMMIT');
    } catch (err) {
        db.exec('ROLLBACK');
        throw err;
    }
}

router.get('/', requireAuth, guarded('reading notifications', (req, res) => {
    const open = db
        .prepare(
            `SELECT key, kind, opened_at, last_detail AS text FROM notification_incidents
              WHERE resolved_at IS NULL ORDER BY opened_at`
        )
        .all();
    res.json({ ...publicView(readNotifyConfig(db)), open, recent: recent(db) });
}));

router.put('/rules', requireAuth, guarded('saving notification rules', (req, res) => {
    const body = req.body || {};
    const invalid = rulesError(body);
    if (invalid) return bad(res, invalid.field, invalid.error);
    const { rules } = readNotifyConfig(db);
    const next = {
        events: { ...rules.events, ...body.events },
        quiet: { ...rules.quiet, ...body.quiet },
        reminders: body.reminders ?? rules.reminders,
    };
    setConfig(RULES_KEY, JSON.stringify(next));
    return res.json(publicView(readNotifyConfig(db)));
}));

router.put('/channels/:id', requireAuth, knownChannel, guarded('saving a notification channel', (req, res) => {
    const { id } = req.params;
    const def = CHANNELS[id];
    const { enabled } = req.body || {};
    if (enabled !== undefined && typeof enabled !== 'boolean') {
        return bad(res, 'enabled', 'enabled must be a boolean');
    }
    const fields = readFields(req, res);
    if (!fields) return undefined;
    const current = readNotifyConfig(db).channels[id];
    const next = { ...current.fields, ...fields };
    const missing = Object.keys(def.fields).find((name) => !next[name]);
    if ((enabled ?? current.enabled) && missing) {
        return bad(res, missing, 'fill this in before you switch it on');
    }
    inTransaction(() => {
        for (const [name, value] of Object.entries(fields)) {
            if (value === '') deleteKey(db, def.fields[name].key);
            else setConfig(def.fields[name].key, value);
        }
        if (enabled !== undefined) setConfig(def.enabledKey, enabled ? '1' : '0');
        // A new URL is pinged on the next tick instead of after 5 minutes.
        if (id === 'healthchecks') deleteKey(db, LAST_PING_KEY);
    });
    return res.json(publicView(readNotifyConfig(db)));
}));

router.post('/channels/:id/test', requireAuth, knownChannel, guarded('testing a notification channel', async (req, res) => {
    const { id } = req.params;
    const typed = readFields(req, res);
    if (!typed) return undefined;
    const stored = readNotifyConfig(db).channels[id].fields;
    const fields = Object.fromEntries(
        Object.keys(CHANNELS[id].fields).map((name) => [name, typed[name] || stored[name]])
    );
    const missing = Object.keys(fields).find((name) => !fields[name]);
    if (missing) return bad(res, missing, 'fill this in first');
    let result;
    if (id === 'healthchecks') {
        result = await sendPing(fields.ping_url, router.deps.pingFetch);
        if (fields.ping_url === stored.ping_url) savePing(db, Date.now(), result);
    } else {
        const title = db.prepare("SELECT value FROM app_config WHERE key = 'app_title'").get();
        result = await SENDERS[id](fields, {
            title: title ? title.value : 'AudioStreamLogger',
            text: messages.test(LABELS[id]),
            httpClient: router.deps.httpClient,
        });
    }
    if (!result.ok) return res.status(502).json({ error: result.error });
    return res.json({ ok: true });
}));

module.exports = router;
