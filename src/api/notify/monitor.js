/**
 * Notification monitor. Runs in the api process on a 60 s timer, reads state
 * from the DB and the audio volume, evaluates incidents (see evaluate.js), puts
 * Dutch messages in the outbox (outbox.js, which sends them) and persists incident
 * state in notification_incidents so a restart never re-sends an alert. After a
 * good pass it pings Healthchecks (healthchecks.js), so that goes quiet when the
 * api, the database or this monitor is broken.
 *
 * A monitor failure must never affect the API: every tick is wrapped and only
 * logs a (token-free) message.
 */
const fs = require('fs');
const path = require('path');
const log = require('../lib/log');
const { readNotifyConfig, isQuiet } = require('./config');
const { defaultHttpClient } = require('./http');
const { enqueue, flush, prune } = require('./outbox');
const { pingIfDue } = require('./healthchecks');
const { evaluate } = require('./evaluate');
const { messages } = require('./messages');
const { stateFor } = require('../lib/resolvers/state');

const TICK_MS = 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const PREV_HOUR_CHECK_MINUTE = 15;
const MAX_JOB_ALERTS_PER_TICK = 5;
const AUDIO_EXTS = new Set(['aac', 'mp3', 'opus', 'ogg', 'flac', 'wav', 'm4a']);
const DEFAULT_AUDIO_DIR = path.join(__dirname, '../audio');

const pad = (n) => String(n).padStart(2, '0');
/** Local (container TZ = Europe/Amsterdam) slot parts for a timestamp. */
function slotParts(ms) {
    const d = new Date(ms);
    return {
        date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
        hour: pad(d.getHours()),
    };
}
const isoToSql = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

/** Audio files of `folder` whose name carries `stamp` (incl. .partN), with mtimes. */
function filesForStamp(deps, folder, stamp) {
    let names;
    try {
        names = deps.readdir(path.join(deps.audioDir, folder));
    } catch {
        return [];
    }
    const prefix = `${folder}-${stamp}`;
    const out = [];
    for (const name of names) {
        if (!name.startsWith(prefix)) continue;
        const rest = name.slice(prefix.length);
        if (!/^(\.part\d+)?\.[a-z0-9]+$/.test(rest)) continue;
        if (!AUDIO_EXTS.has(rest.slice(rest.lastIndexOf('.') + 1))) continue;
        try {
            out.push({ name, mtimeMs: deps.stat(path.join(deps.audioDir, folder, name)).mtimeMs });
        } catch {
            // vanished between readdir and stat (merge/cleaner)
        }
    }
    return out;
}

function collectState(deps, rules) {
    const { db } = deps;
    const nowMs = deps.now();
    const hourStartMs = Math.floor(nowMs / HOUR_MS) * HOUR_MS; // UTC-hour aligned; Amsterdam offsets are whole hours
    const cur = slotParts(hourStartMs);
    // One entry per user-visible stream. The derived audio companion of a video
    // stream is not a stream of its own: its folder is where the video stream's
    // audio is written, so it supplies the activity of the video stream. A dormant
    // companion (the stream was converted back to audio) is never listed, so it
    // cannot raise a false stream_down.
    const rows = db
        .prepare(
            `SELECT s.folder, s.name, s.created_at, s.url, s.kind, s.resolver_state,
                    CASE WHEN s.kind = 'video'
                         THEN COALESCE((SELECT d.folder FROM streams d WHERE d.derived_from = s.id LIMIT 1), s.folder || '-audio')
                         ELSE s.folder END AS activity_folder
               FROM streams s WHERE s.derived_from IS NULL ORDER BY s.sort_order, s.id`
        )
        .all();
    const streams = rows.map((r) => {
        // Failure counter of the recorder, valid only for the stream's current URL.
        const rs = stateFor(r.resolver_state, { url: r.url, kind: r.kind });
        return {
        failures: rs ? rs.failures || 0 : 0,
        lastError: rs && rs.lastError ? rs.lastError : null,
        folder: r.folder,
        name: r.name,
        activityFolder: r.activity_folder,
        createdAtMs: Date.parse(`${String(r.created_at).replace(' ', 'T')}Z`) || null,
        };
    });

    const lastActivityMs = {};
    for (const st of streams) {
        const files = filesForStamp(deps, st.activityFolder, `${cur.date}-${cur.hour}`);
        lastActivityMs[st.folder] = files.length ? Math.max(...files.map((f) => f.mtimeMs)) : null;
    }

    // Previous hour is only judged once merges have had time to run (after :15).
    let prev = null;
    if (new Date(nowMs).getMinutes() >= PREV_HOUR_CHECK_MINUTE && rules.events.hour_missing) {
        const startMs = hourStartMs - HOUR_MS;
        const p = slotParts(startMs);
        const rows = db
            .prepare("SELECT stream_folder FROM recordings WHERE date = ? AND hour = ? AND status != 'missing'")
            .all(p.date, p.hour);
        const present = new Set(rows.map((r) => r.stream_folder));
        for (const st of streams) {
            if (present.has(st.activityFolder) || filesForStamp(deps, st.activityFolder, `${p.date}-${p.hour}`).length) {
                present.add(st.folder);
            }
        }
        prev = { ...p, startMs, present };
    }

    let disk = null;
    try {
        const s = deps.statfs(deps.audioDir);
        if (s && s.blocks > 0) {
            disk = { pct: Math.round(((s.blocks - s.bavail) / s.blocks) * 100) };
        }
    } catch (err) {
        log.warn('notify: disk usage unavailable:', err.message);
    }

    const failedJobs = db
        .prepare(
            "SELECT id, type, output FROM jobs WHERE status = 'failed' AND finished_at >= ? ORDER BY id LIMIT 50"
        )
        .all(isoToSql(nowMs - HOUR_MS));

    const hb = db.prepare("SELECT value FROM app_config WHERE key = 'recorder_last_heartbeat'").get();
    const hbMs = hb ? Date.parse(hb.value) : NaN;

    const incidents = new Map(
        db
            .prepare('SELECT key, kind, opened_at, notified_at, resolved_at FROM notification_incidents')
            .all()
            .map((r) => [r.key, r])
    );
    return {
        nowMs,
        events: rules.events,
        remind: rules.reminders && !isQuiet(rules.quiet, new Date(nowMs)),
        streams,
        lastActivityMs,
        hourStartMs,
        prev,
        disk,
        failedJobs,
        heartbeatMs: Number.isFinite(hbMs) ? hbMs : null,
        incidents,
    };
}

function persist(db, action, nowIso, detail) {
    if (action.op === 'open') {
        db.prepare(
            `INSERT INTO notification_incidents (key, kind, opened_at, notified_at, resolved_at, last_detail)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET opened_at = excluded.opened_at,
               notified_at = excluded.notified_at, resolved_at = excluded.resolved_at,
               last_detail = excluded.last_detail`
        ).run(action.key, action.kind, nowIso, nowIso, action.oneShot ? nowIso : null, detail || null);
    } else if (action.op === 'remind') {
        db.prepare('UPDATE notification_incidents SET notified_at = ? WHERE key = ?').run(nowIso, action.key);
    } else {
        db.prepare('UPDATE notification_incidents SET resolved_at = ? WHERE key = ?').run(nowIso, action.key);
    }
}

/** Turn the actions into messages; chatty kinds are grouped into one message per tick. */
function buildBatches(actions, nowMs) {
    const batches = [];
    const names = (op, kind) =>
        actions.filter((a) => a.op === op && (!kind || a.kind === kind) && !a.silent);
    const downs = names('open', 'stream_down');
    if (downs.length) batches.push({ text: messages.streamsDown(downs.map((a) => a.name)), actions: downs });
    const ups = names('resolve', 'stream_down');
    if (ups.length) batches.push({ text: messages.streamsRecovered(ups.map((a) => a.name)), actions: ups });
    for (const a of names('open', 'source_failing')) {
        batches.push({ text: messages.sourceFailing(a.name, a.failures, a.reason), actions: [a] });
    }
    for (const a of names('resolve', 'source_failing')) {
        batches.push({ text: messages.sourceRecovered(a.name), actions: [a] });
    }
    const missing = names('open', 'hour_missing');
    if (missing.length) {
        batches.push({
            text: messages.hoursMissing(missing.map((a) => a.name), missing[0].date, missing[0].hour),
            actions: missing,
        });
    }
    for (const a of names('open', 'disk_high')) batches.push({ text: messages.diskHigh(a.pct), actions: [a] });
    for (const a of names('resolve', 'disk_high')) batches.push({ text: messages.diskRecovered(a.pct), actions: [a] });
    for (const a of names('open', 'job_failed').slice(0, MAX_JOB_ALERTS_PER_TICK)) {
        batches.push({ text: messages.jobFailed(a.jobType, a.detail), actions: [a] });
    }
    for (const a of names('open', 'recorder_stale')) {
        batches.push({ text: messages.recorderStale(new Date(a.sinceMs)), actions: [a] });
    }
    for (const a of names('resolve', 'recorder_stale')) {
        batches.push({ text: messages.recorderRecovered(), actions: [a] });
    }
    const reminders = names('remind');
    if (reminders.length) {
        batches.push({
            text: messages.reminder(
                reminders.map((a) => ({ ...a, openedAt: new Date(a.openedAtMs) })),
                new Date(nowMs)
            ),
            actions: reminders,
        });
    }
    return batches;
}

/** One evaluation + delivery pass. Returns the number of messages sent. */
async function runOnce(deps) {
    const { db } = deps;
    const cfg = readNotifyConfig(db);
    const state = collectState(deps, cfg.rules);
    const nowIso = new Date(state.nowMs).toISOString();
    const actions = evaluate(state);

    // The incident and its message are stored together, so neither gets lost.
    db.exec('BEGIN IMMEDIATE');
    try {
        for (const a of actions.filter((x) => x.silent)) persist(db, a, nowIso);
        for (const batch of buildBatches(actions, state.nowMs)) {
            const { kind, op } = batch.actions[0];
            enqueue(db, cfg, { kind: op === 'remind' ? 'reminder' : kind, op, text: batch.text }, state.nowMs);
            for (const a of batch.actions) persist(db, a, nowIso, batch.text.slice(0, 200));
        }
        // Housekeeping: drop resolved incidents and history older than 30 days.
        db.prepare('DELETE FROM notification_incidents WHERE resolved_at IS NOT NULL AND resolved_at < ?').run(
            new Date(state.nowMs - 30 * 24 * HOUR_MS).toISOString()
        );
        prune(db, state.nowMs);
        db.exec('COMMIT');
    } catch (err) {
        db.exec('ROLLBACK');
        throw err;
    }

    const title = db.prepare("SELECT value FROM app_config WHERE key = 'app_title'").get();
    return flush({
        db,
        cfg,
        nowMs: state.nowMs,
        title: title ? title.value : 'AudioStreamLogger',
        silent: isQuiet(cfg.rules.quiet, new Date(state.nowMs)),
        httpClient: deps.httpClient,
    });
}

/** Start the 60 s timer. The returned timer is unref()ed; clear it on shutdown. */
function startMonitor({ db, httpClient = defaultHttpClient, intervalMs = TICK_MS, ...overrides }) {
    const deps = {
        db,
        httpClient,
        now: () => Date.now(),
        statfs: (dir) => fs.statfsSync(dir),
        readdir: (dir) => fs.readdirSync(dir),
        stat: (p) => fs.statSync(p),
        audioDir: DEFAULT_AUDIO_DIR,
        ...overrides,
    };
    let busy = false;
    const timer = setInterval(async () => {
        if (busy) return;
        busy = true;
        try {
            await runOnce(deps);
            await pingIfDue(deps);
        } catch (err) {
            log.error('notify: monitor tick failed:', err && err.message);
        } finally {
            busy = false;
        }
    }, intervalMs);
    timer.unref();
    return timer;
}

module.exports = { startMonitor, runOnce, collectState, TICK_MS };
