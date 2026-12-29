/**
 * Hands the recordings from one recorder container to the next at the start of an
 * hour, without a gap. scripts/update.sh runs both for a few minutes; this module
 * decides which of the two may start new recordings.
 *
 * They share one row, app_config.recorder_handover:
 *   { at, from, to, beats: { <container>: { t, n } } }
 *   at     epoch ms of the hour from which the new recorder records
 *   from   the running recorder, written by update.sh
 *   to     the new recorder, written by itself once it is ready
 *   beats  a sign of life of each (t = epoch ms) and its number of ffmpegs (n)
 *
 * The owner is `from` until `at`, and `to` after it. An owner without a sign of life
 * loses the recordings to the other one, so no hour is ever without a recorder. No
 * row is the normal situation: one recorder, which owns everything.
 */
const os = require('os');

const KEY = 'recorder_handover';
// Longer than a write can wait for a busy database (see recordings-db.js).
const STALE_MS = 45 * 1000;
// A recorder that cannot read the database at boot records anyway after this long.
const UNKNOWN_MS = 60 * 1000;

function alive(row, id, nowMs) {
    const beat = row.beats && row.beats[id];
    return Boolean(beat && nowMs - beat.t < STALE_MS);
}

function ownerOf(row, nowMs) {
    return nowMs < row.at || !row.to ? row.from : row.to;
}

// The row after a sign of life of `me`: also signs up as the next recorder, or takes
// over from an owner that is gone.
function nextRow(row, me, { nowMs, ready, active }) {
    const next = { ...row, beats: { ...row.beats, [me]: { t: nowMs, n: active } } };
    const owner = ownerOf(row, nowMs);
    if (owner !== me && !alive(row, owner, nowMs)) {
        if (me === row.from) {
            next.to = null;
        } else {
            next.to = me;
            next.at = Math.min(row.at, nowMs);
        }
    } else if (me !== row.from && nowMs < row.at && ready && !(row.to && alive(row, row.to, nowMs))) {
        next.to = me;
    }
    return next;
}

function createHandover({ getDb, withBusyRetry = (fn) => fn(), me = os.hostname(), now = Date.now, log }) {
    const bootedAt = now();
    let row = null;
    let known = false;
    let failing = false;

    const read = (db) => {
        const found = db.prepare('SELECT value FROM app_config WHERE key = ?').get(KEY);
        const value = found ? JSON.parse(found.value) : null;
        return value && value.from && Number.isFinite(value.at) ? value : null;
    };
    const write = (db, value) => {
        db.prepare('UPDATE app_config SET value = ? WHERE key = ?').run(JSON.stringify(value), KEY);
    };
    // In one transaction, so the two recorders never overwrite each other's part.
    function change(fn) {
        const db = getDb();
        if (!read(db)) {
            return null;
        }
        return withBusyRetry(() => {
            db.exec('BEGIN IMMEDIATE');
            try {
                const current = read(db);
                const next = current && fn(current);
                if (next) {
                    write(db, next);
                }
                db.exec('COMMIT');
                return next;
            } catch (err) {
                db.exec('ROLLBACK');
                throw err;
            }
        });
    }

    // Reads the row and gives a sign of life. After an error the last known row counts.
    function sync({ active = 0, ready = true } = {}) {
        try {
            row = change((current) => nextRow(current, me, { nowMs: now(), ready, active }));
            known = true;
            failing = false;
        } catch (err) {
            if (!failing) {
                log.error('recorder: handover state not available:', err.message);
            }
            failing = true;
        }
    }
    // May this recorder start recordings now?
    function mine() {
        if (!known) {
            return now() - bootedAt >= UNKNOWN_MS;
        }
        return !row || ownerOf(row, now()) === me;
    }
    // On a normal stop: the other recorder need not wait until the beat is stale.
    function leave() {
        try {
            change((current) => {
                const beats = { ...current.beats };
                delete beats[me];
                return { ...current, beats };
            });
        } catch (err) {
            log.error('recorder: could not leave the handover:', err.message);
        }
    }
    return { sync, mine, leave };
}

module.exports = { createHandover, nextRow, ownerOf, alive, KEY, STALE_MS, UNKNOWN_MS };
