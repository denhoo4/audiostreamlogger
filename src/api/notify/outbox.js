/**
 * Every message is stored first and sent after that. So the admin screen has a
 * history, one channel that is down does not hold up or repeat the other, and a
 * message survives a restart of the api.
 */
const log = require('../lib/log');
const { MESSAGE_CHANNELS } = require('./config');
const { sendTelegram } = require('./telegram');
const { sendPushover } = require('./pushover');
const { messages } = require('./messages');

const MIN = 60 * 1000;
const RETRY_AFTER_MS = [1, 2, 5, 15, 30].map((m) => m * MIN);
const GIVE_UP_AFTER_MS = 24 * 60 * MIN;
const LATE_AFTER_MS = 5 * MIN;
const KEEP_MS = 30 * 24 * 60 * MIN;
const iso = (ms) => new Date(ms).toISOString();

const SENDERS = {
    telegram: (fields, msg) =>
        sendTelegram({ token: fields.token, chatId: fields.chat_id, ...msg }),
    pushover: (fields, msg) =>
        sendPushover({ userKey: fields.user_key, apiToken: fields.api_token, ...msg }),
};

/** Store one message for all active channels. Without any it is only in the history. */
function enqueue(db, cfg, { kind, op, text }, nowMs) {
    const id = db
        .prepare('INSERT INTO notifications (created_at, kind, op, text) VALUES (?, ?, ?, ?)')
        .run(iso(nowMs), kind, op, text).lastInsertRowid;
    const add = db.prepare(
        "INSERT INTO notification_deliveries (notification_id, channel, status, next_attempt_at) VALUES (?, ?, 'pending', ?)"
    );
    for (const channel of MESSAGE_CHANNELS) {
        if (cfg.channels[channel].active) add.run(id, channel, iso(nowMs));
    }
}

/** Send what is waiting, per channel in order. Returns the number of messages sent. */
async function flush({ db, cfg, nowMs, title, silent, httpClient }) {
    const finish = db.prepare(
        `UPDATE notification_deliveries SET status = ?, attempts = attempts + 1, next_attempt_at = ?, sent_at = ?, error = ?
          WHERE notification_id = ? AND channel = ?`
    );
    const sendAll = async (channel) => {
        const rows = db
            .prepare(
                `SELECT d.notification_id AS id, d.attempts, d.next_attempt_at, n.created_at, n.text
                   FROM notification_deliveries d JOIN notifications n ON n.id = d.notification_id
                  WHERE d.channel = ? AND d.status = 'pending' ORDER BY d.notification_id`
            )
            .all(channel);
        let sent = 0;
        for (const row of rows) {
            if (!cfg.channels[channel].active) {
                finish.run('failed', null, null, 'channel was switched off', row.id, channel);
                continue;
            }
            // The oldest message waits, so the rest does too: a recovery never overtakes its alert.
            if (Date.parse(row.next_attempt_at) > nowMs) break;
            const age = nowMs - Date.parse(row.created_at);
            const res = await SENDERS[channel](cfg.channels[channel].fields, {
                title,
                text: age > LATE_AFTER_MS ? messages.late(row.text, new Date(row.created_at)) : row.text,
                silent,
                httpClient,
            });
            if (res.ok) {
                finish.run('sent', null, iso(nowMs), null, row.id, channel);
                sent += 1;
                continue;
            }
            log.warn(`notify: ${channel} send failed: ${res.error}`);
            if (res.temporary && age < GIVE_UP_AFTER_MS) {
                const wait = RETRY_AFTER_MS[Math.min(row.attempts, RETRY_AFTER_MS.length - 1)];
                finish.run('pending', iso(nowMs + wait), null, res.error, row.id, channel);
                break;
            }
            finish.run('failed', null, null, res.error, row.id, channel);
        }
        return sent;
    };
    const counts = await Promise.all(MESSAGE_CHANNELS.map(sendAll));
    return counts.reduce((a, b) => a + b, 0);
}

/** Drop history older than 30 days. */
function prune(db, nowMs) {
    const before = iso(nowMs - KEEP_MS);
    db.prepare(
        'DELETE FROM notification_deliveries WHERE notification_id IN (SELECT id FROM notifications WHERE created_at < ?)'
    ).run(before);
    db.prepare('DELETE FROM notifications WHERE created_at < ?').run(before);
}

/** The newest messages with the state of every delivery, for the admin screen. */
function recent(db, limit = 50) {
    const rows = db
        .prepare('SELECT id, created_at, kind, op, text FROM notifications ORDER BY id DESC LIMIT ?')
        .all(limit);
    const deliveries = db.prepare(
        'SELECT channel, status, error, sent_at FROM notification_deliveries WHERE notification_id = ? ORDER BY channel'
    );
    return rows.map((r) => ({ ...r, deliveries: deliveries.all(r.id).map((d) => ({ ...d })) }));
}

module.exports = { enqueue, flush, prune, recent, SENDERS };
