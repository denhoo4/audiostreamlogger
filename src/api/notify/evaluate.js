/**
 * Pure incident evaluation for the Telegram notifier: no I/O, no clock.
 *
 * Given the observed state and the persisted incidents it returns the list of
 * actions to take: `open` (send an alert, record the incident) and `resolve`
 * (send a recovery message where the kind has one, mark the incident resolved).
 * A `silent` resolve closes an incident without a message (event switched off,
 * stream deleted). Hysteresis keeps flapping sources from re-alerting.
 */
const MIN = 60 * 1000;
const STREAM_DOWN_AFTER_MS = 10 * MIN;
const STREAM_UP_WITHIN_MS = 2 * MIN;
const RECORDER_STALE_AFTER_MS = 5 * MIN;
// Consecutive failed recording attempts of a source before one alert is sent.
const SOURCE_FAILING_AFTER = 3;
const DISK_OPEN_PCT = 85;
const DISK_CLEAR_PCT = 80;

function isOpen(incidents, key) {
    const inc = incidents.get(key);
    return Boolean(inc && !inc.resolved_at);
}

/**
 * @param {object} s
 * @param {number} s.nowMs
 * @param {Record<string, boolean>} s.events enabled flags per event kind
 * @param {{folder:string,name:string,createdAtMs:number|null,failures?:number,lastError?:string|null}[]} s.streams
 * @param {Record<string, number|null>} s.lastActivityMs newest audio mtime of the current hour per folder
 * @param {number} s.hourStartMs start of the current local hour
 * @param {{date:string,hour:string,startMs:number,present:Set<string>}|null} s.prev previous hour (null when not due)
 * @param {{pct:number}|null} s.disk
 * @param {{id:number,type:string,output:string}[]} s.failedJobs recent failed jobs
 * @param {number|null} s.heartbeatMs last recorder heartbeat, null when unknown
 * @param {Map<string,{kind:string,resolved_at:string|null}>} s.incidents
 */
function evaluate(s) {
    const actions = [];
    const seen = new Set();
    const on = (kind) => s.events[kind] !== false;

    const recorderStale =
        s.heartbeatMs !== null && s.nowMs - s.heartbeatMs > RECORDER_STALE_AFTER_MS;

    // (a) stream not recording
    if (on('stream_down')) {
        for (const st of s.streams) {
            const key = `stream_down:${st.folder}`;
            seen.add(key);
            const baseline = Math.max(s.hourStartMs, st.createdAtMs || 0);
            const last = Math.max(baseline, s.lastActivityMs[st.folder] || 0);
            const age = s.nowMs - last;
            const open = isOpen(s.incidents, key);
            if (!open && age > STREAM_DOWN_AFTER_MS && !recorderStale) {
                actions.push({ op: 'open', kind: 'stream_down', key, name: st.name });
            } else if (open && age <= STREAM_UP_WITHIN_MS) {
                actions.push({ op: 'resolve', kind: 'stream_down', key, name: st.name });
            }
        }
    }

    // (a2) source failing: >= 3 consecutive failed attempts (recorder counter in
    // streams.resolver_state), one alert, one recovery when the counter is back to 0.
    if (on('source_failing')) {
        for (const st of s.streams) {
            const key = `source_failing:${st.folder}`;
            seen.add(key);
            const failures = st.failures || 0;
            const open = isOpen(s.incidents, key);
            if (!open && failures >= SOURCE_FAILING_AFTER) {
                actions.push({ op: 'open', kind: 'source_failing', key, name: st.name, failures, reason: st.lastError || null });
            } else if (open && failures === 0) {
                actions.push({ op: 'resolve', kind: 'source_failing', key, name: st.name });
            }
        }
    }
    // (b) hour missing (one-shot per stream+hour)
    if (on('hour_missing') && s.prev) {
        for (const st of s.streams) {
            const key = `hour_missing:${st.folder}:${s.prev.date}-${s.prev.hour}`;
            if (s.incidents.has(key)) continue;
            if (st.createdAtMs !== null && st.createdAtMs > s.prev.startMs) continue;
            if (!s.prev.present.has(st.folder)) {
                actions.push({
                    op: 'open',
                    kind: 'hour_missing',
                    key,
                    name: st.name,
                    date: s.prev.date,
                    hour: s.prev.hour,
                    oneShot: true,
                });
            }
        }
    }

    // (c) disk usage, with hysteresis
    if (on('disk_high')) {
        seen.add('disk_high');
        if (s.disk) {
            const open = isOpen(s.incidents, 'disk_high');
            if (!open && s.disk.pct >= DISK_OPEN_PCT) {
                actions.push({ op: 'open', kind: 'disk_high', key: 'disk_high', pct: s.disk.pct });
            } else if (open && s.disk.pct < DISK_CLEAR_PCT) {
                actions.push({ op: 'resolve', kind: 'disk_high', key: 'disk_high', pct: s.disk.pct });
            }
        }
    }

    // (d) failed worker jobs (one-shot per job id)
    if (on('job_failed')) {
        for (const job of s.failedJobs) {
            const key = `job_failed:${job.id}`;
            if (s.incidents.has(key)) continue;
            actions.push({
                op: 'open',
                kind: 'job_failed',
                key,
                jobType: job.type,
                detail: job.output,
                oneShot: true,
            });
        }
    }

    // (e) recorder heartbeat
    if (on('recorder_stale')) {
        seen.add('recorder_stale');
        if (s.heartbeatMs !== null) {
            const open = isOpen(s.incidents, 'recorder_stale');
            if (!open && recorderStale) {
                actions.push({ op: 'open', kind: 'recorder_stale', key: 'recorder_stale', sinceMs: s.heartbeatMs });
            } else if (open && !recorderStale) {
                actions.push({ op: 'resolve', kind: 'recorder_stale', key: 'recorder_stale' });
            }
        }
    }

    // Close incidents that are no longer evaluated (event off, stream deleted).
    for (const [key, inc] of s.incidents) {
        if (inc.resolved_at || seen.has(key)) continue;
        if (['stream_down', 'source_failing', 'disk_high', 'recorder_stale'].includes(inc.kind)) {
            actions.push({ op: 'resolve', kind: inc.kind, key, silent: true });
        }
    }
    return actions;
}

module.exports = {
    evaluate,
    STREAM_DOWN_AFTER_MS,
    STREAM_UP_WITHIN_MS,
    RECORDER_STALE_AFTER_MS,
    SOURCE_FAILING_AFTER,
    DISK_OPEN_PCT,
    DISK_CLEAR_PCT,
};
