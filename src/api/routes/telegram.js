/**
 * /api/telegram: admin-only configuration of the Telegram notifier.
 *
 * The bot token is write-only: GET returns `token_set` + the last 4 characters
 * (`token_hint`), never the token. PUT: `token` omitted keeps the stored one,
 * an empty string clears it. POST /test sends one test message (send-only; the
 * app never polls Telegram, see notify/telegram.js).
 */
const express = require('express');
const router = express.Router();
const db = require('../db');
const { requireAuth } = require('../auth/middleware');
const { setConfig, ConfigValidationError } = require('../services/app-config');
const {
    TELEGRAM_TOKEN_RE,
    TELEGRAM_CHAT_ID_RE,
    TELEGRAM_EVENT_KEYS,
    readTelegramConfig,
    publicView,
    deleteKey,
} = require('../notify/config');
const { sendTelegram, defaultHttpClient } = require('../notify/telegram');
const { messages } = require('../notify/messages');

// Injectable for tests (they swap `router.deps.httpClient` for a fake).
router.deps = { httpClient: defaultHttpClient };

const bad = (res, field, error) => res.status(400).json({ error, field });

router.get('/', requireAuth, (req, res) => {
    try {
        return res.json(publicView(readTelegramConfig(db)));
    } catch (err) {
        console.error('Error reading telegram config:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.put('/', requireAuth, (req, res) => {
    const body = req.body || {};
    const current = readTelegramConfig(db);
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
        return bad(res, 'enabled', 'enabled must be a boolean');
    }
    if (body.token !== undefined) {
        if (typeof body.token !== 'string' || (body.token !== '' && !TELEGRAM_TOKEN_RE.test(body.token))) {
            return bad(res, 'token', 'invalid Telegram bot token format');
        }
    }
    if (body.chat_id !== undefined) {
        if (typeof body.chat_id !== 'string' || (body.chat_id !== '' && !TELEGRAM_CHAT_ID_RE.test(body.chat_id))) {
            return bad(res, 'chat_id', 'chat id must be a number (negative for groups)');
        }
    }
    if (body.events !== undefined) {
        const e = body.events;
        if (
            !e ||
            typeof e !== 'object' ||
            Array.isArray(e) ||
            !Object.entries(e).every(([k, v]) => TELEGRAM_EVENT_KEYS.includes(k) && typeof v === 'boolean')
        ) {
            return bad(res, 'events', 'events must be an object of known event booleans');
        }
    }
    const nextToken = body.token === undefined ? current.token : body.token;
    const nextChat = body.chat_id === undefined ? current.chatId : body.chat_id;
    const nextEnabled = body.enabled === undefined ? current.enabled : body.enabled;
    if (nextEnabled && (!nextToken || !nextChat)) {
        return bad(res, nextToken ? 'chat_id' : 'token', 'a bot token and chat id are required to enable notifications');
    }
    try {
        if (body.token !== undefined) {
            if (body.token === '') deleteKey(db, 'telegram_bot_token');
            else setConfig('telegram_bot_token', body.token);
        }
        if (body.chat_id !== undefined) {
            if (body.chat_id === '') deleteKey(db, 'telegram_chat_id');
            else setConfig('telegram_chat_id', body.chat_id);
        }
        if (body.events !== undefined) {
            setConfig('telegram_events', JSON.stringify({ ...current.events, ...body.events }));
        }
        if (body.enabled !== undefined) {
            setConfig('telegram_enabled', body.enabled ? '1' : '0');
        }
        return res.json(publicView(readTelegramConfig(db)));
    } catch (err) {
        if (err instanceof ConfigValidationError) {
            return bad(res, err.field, err.error);
        }
        console.error('Error saving telegram config:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
    }
});

// POST /api/telegram/test {token?, chat_id?}: sends one test message. Values in
// the body (not yet saved) win over the stored ones so the admin can test before
// saving; the token is never echoed back.
router.post('/test', requireAuth, async (req, res) => {
    const body = req.body || {};
    const current = readTelegramConfig(db);
    const token = typeof body.token === 'string' && body.token ? body.token : current.token;
    const chatId = typeof body.chat_id === 'string' && body.chat_id ? body.chat_id : current.chatId;
    if (!token || !TELEGRAM_TOKEN_RE.test(token)) {
        return bad(res, 'token', 'enter a valid bot token first');
    }
    if (!chatId || !TELEGRAM_CHAT_ID_RE.test(chatId)) {
        return bad(res, 'chat_id', 'enter a valid chat id first');
    }
    const result = await sendTelegram({
        token,
        chatId,
        text: messages.test(),
        httpClient: router.deps.httpClient,
    });
    if (!result.ok) {
        return res.status(502).json({ error: result.error });
    }
    return res.json({ ok: true });
});

module.exports = router;
