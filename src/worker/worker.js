/**
 * Generic worker service (design §2).
 *
 * Boot: write /tmp/heartbeat, open the RW handle (bounded SQLITE_BUSY retry so a
 * not-yet-ready DB is tolerated), run the boot stale-`running` reclaim, log a
 * greppable "worker OK". Then start TWO INDEPENDENT timers:
 *   - a heartbeat setInterval(5000) NOT coupled to the tick body, so it keeps
 *     firing in the gaps between a running handler's per-file synchronous calls
 *     and does not go stale while a legitimate job makes progress (§2.3/§2.7);
 *   - a setTimeout-driven poll loop (POLL_MS=3000), non-overlapping: the next
 *     tick is scheduled in a finally only after the current one returns.
 *
 * Each tick: read all pending oldest-first, planTick, apply skip-then-claim, run
 * the claimed handler (async, awaited; its children never block the event loop), then writeTerminal with capped output.
 */
const fs = require('fs');
const log = require('./log');
const { openDb, withBusyRetry, sleepSync } = require('./db');
const { planTick, applyPlan } = require('./claim');
const { runCleaner } = require('./handlers/cleaner');
const { runPeakfileGenerator } = require('./handlers/peakfilegenerator');
const { runReconcile } = require('./handlers/reconcile');
const { treatHoursClosed } = require('./hour-window');
const { runVideoFinalize } = require('./handlers/videofinalize');

const HEARTBEAT = '/tmp/heartbeat';
const HEARTBEAT_MS = 5000;
const POLL_MS = 3000;
const OUTPUT_CAP_BYTES = 65536; // 64 KiB
const TERMINAL_MAX_ATTEMPTS = 5;
const TERMINAL_SLEEP_MS = 200;

const HANDLERS = {
    cleaner: runCleaner,
    peakfilegenerator: runPeakfileGenerator,
    reconcile: runReconcile,
    videofinalize: runVideoFinalize,
};

function writeHeartbeat() {
    try {
        fs.writeFileSync(HEARTBEAT, new Date().toISOString());
    } catch (err) {
        log.error('worker: failed to write heartbeat:', err.message);
    }
}

// Module-level id of the job currently being executed (null when idle). Set in
// runClaimedJob before the handler runs and cleared in its finally, so the 5s
// status timer can report 'running'/'idle' + the live job id without coupling
// to the tick body.
let currentJobId = null;

/**
 * Best-effort status report into app_config (design: FEAT-002). UPSERTs
 * worker_last_heartbeat / worker_status / worker_current_job_id over the
 * worker's own RW handle, each inside withBusyRetry, all wrapped in try/catch so
 * a contended or failed status write only logs and NEVER crashes the worker. The
 * /tmp/heartbeat file write (compose healthcheck) stays separate and intact.
 */
function writeWorkerStatus(db, { status, currentJobId }) {
    try {
        const upsert = db.prepare(
            'INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
        );
        withBusyRetry(() => upsert.run('worker_last_heartbeat', new Date().toISOString()));
        withBusyRetry(() => upsert.run('worker_status', status));
        withBusyRetry(() =>
            upsert.run('worker_current_job_id', currentJobId == null ? '' : String(currentJobId))
        );
    } catch (err) {
        log.error('worker: failed to write status:', err.message);
    }
}

/**
 * Keep the last OUTPUT_CAP_BYTES bytes of `output`, prefixed with a truncation
 * marker. Operates on a UTF-8 Buffer so the budget is byte-exact; the tail is
 * decoded with a lenient TextDecoder so a split leading multi-byte sequence is
 * dropped rather than rendered as a broken character (design §2.5).
 */
function capOutput(output) {
    const buf = Buffer.from(output, 'utf8');
    if (buf.length <= OUTPUT_CAP_BYTES) return output;
    let start = buf.length - OUTPUT_CAP_BYTES;
    // The byte cut may land inside a multi-byte sequence. Advance past any
    // UTF-8 continuation bytes (0b10xxxxxx) so the retained tail begins on a
    // whole code point — the split leading sequence is dropped, not rendered as
    // a broken U+FFFD mid-word (design §2.5).
    while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
        start += 1;
    }
    const decoded = new TextDecoder('utf-8').decode(buf.subarray(start));
    return '…[output truncated; showing last 64 KiB]\n' + decoded;
}

/**
 * Terminal transition with its own bounded SQLITE_BUSY retry (distinct from the
 * generic tick try/catch): this write MUST land, or the row stays `running` and
 * every later job is skipped until a restart. The boot reclaim is the backstop
 * if all attempts are ultimately lost.
 */
function writeTerminal(db, id, status, output) {
    for (let attempt = 0; attempt < TERMINAL_MAX_ATTEMPTS; attempt++) {
        try {
            db.prepare(
                "UPDATE jobs SET status=?, output=?, finished_at=datetime('now') WHERE id=?"
            ).run(status, output, id);
            return;
        } catch (err) {
            if (!/SQLITE_BUSY/i.test(err.message) || attempt === TERMINAL_MAX_ATTEMPTS - 1) {
                throw err;
            }
            sleepSync(TERMINAL_SLEEP_MS);
        }
    }
}

/**
 * Boot stale-lock reclaim: any row left `running` from a previous worker that
 * was killed mid-job is marked failed so the single-running invariant holds
 * across a restart.
 */
function reclaimStaleRunning(db) {
    const result = withBusyRetry(() =>
        db
            .prepare(
                "UPDATE jobs SET status='failed', output='worker restarted mid-job', finished_at=datetime('now') WHERE status='running'"
            )
            .run()
    );
    if (result.changes > 0) {
        log.error(
            `worker: reclaimed ${result.changes} stale running job(s) on boot`
        );
    }
}

/** Run the handler for a claimed job and write its terminal status. */
async function runClaimedJob(db, job) {
    const handler = HANDLERS[job.type];
    if (handler === undefined) {
        writeTerminal(
            db,
            job.id,
            'failed',
            capOutput(`unknown job type: ${job.type}`)
        );
        log.error(`worker: job ${job.id} (${job.type}) failed: unknown type`);
        return;
    }
    // Track the live job id so the 5s status timer reports 'running' + this id;
    // always cleared in the finally even if the handler throws.
    currentJobId = job.id;
    try {
        const output = await handler(db);
        writeTerminal(db, job.id, 'done', capOutput(output));
    } catch (err) {
        writeTerminal(db, job.id, 'failed', capOutput(String(err && err.stack ? err.stack : err)));
        log.error(`worker: job ${job.id} (${job.type}) failed: ${err.message}`);
    } finally {
        currentJobId = null;
    }
}

/** One poll tick: claim the oldest pending job, skip duplicates of a waiting type, run the claimed job. */
async function tickOnce(db) {
    const pending = db
        .prepare(
            "SELECT id, type, trigger_source, status, created_at FROM jobs WHERE status='pending' ORDER BY created_at, id"
        )
        .all();
    if (pending.length === 0) return;

    const plan = planTick({ pending });
    const claimedId = applyPlan(db, plan);
    if (claimedId === null) return; // lost the claim race; retry next tick

    const job = pending.find((j) => j.id === claimedId);
    inFlight = runClaimedJob(db, job);
    try {
        await inFlight;
    } finally {
        inFlight = null;
    }
}

// --- Graceful shutdown (FEAT-002) -------------------------------------------
// Module-level timer handles + a `stopping` flag, captured in start() so the
// signal handler can clear them. The poll loop checks `stopping` at the top and
// skips re-arming in its finally once shutdown has begun, so no new tick runs
// after a signal. A clean SIGTERM is processed only between synchronous ticks,
// so an in-flight runClaimedJob always finishes before shutdownWorker runs —
// boot reclaimStaleRunning stays the crash backstop for a hard kill.
let heartbeatTimer = null;
let pollTimer = null;
let stopping = false;
let shuttingDown = false;
// Promise of the job currently running (null when idle): shutdown waits for it
// (bounded) so the DB is never closed under a running handler.
let inFlight = null;
const SHUTDOWN_WAIT_MS = 10000;

/**
 * Graceful shutdown mirroring the recorder's shutdown() shape: idempotent guard,
 * stop scheduling, clear every timer (each guarded so a double signal never
 * throws), close the RW handle (guarded so an already-closed handle is safe),
 * then exit 0. The synchronous in-flight job (if any) has already finished
 * because a signal is only processed between ticks.
 */
function shutdownWorker(db, signal) {
    if (shuttingDown) {
        return;
    }
    shuttingDown = true;
    stopping = true;
    log.info(`worker: received ${signal}, shutting down`);

    if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
    }
    if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
    }

    const finish = () => {
        try {
            db.close();
        } catch {
            // already closed / closing failed — safe to ignore during shutdown.
        }
        log.info('worker: shutdown complete, exiting 0');
        process.exit(0);
    };

    if (inFlight === null) {
        finish();
        return;
    }
    // A job is mid-flight: give it a bounded window to finish and write its
    // terminal status (boot reclaim remains the backstop for a hard kill).
    log.info('worker: waiting for the running job to finish');
    const timer = setTimeout(finish, SHUTDOWN_WAIT_MS);
    inFlight.then(
        () => {
            clearTimeout(timer);
            finish();
        },
        () => {
            clearTimeout(timer);
            finish();
        }
    );
}

/**
 * Independent heartbeat timer. Because every handler is async and never blocks
 * the event loop, it keeps firing while a long job runs.
 */
function startHeartbeat(db, intervalMs = HEARTBEAT_MS) {
    return setInterval(() => {
        writeHeartbeat();
        writeWorkerStatus(db, {
            status: currentJobId === null ? 'idle' : 'running',
            currentJobId,
        });
    }, intervalMs);
}

function start() {
    writeHeartbeat();
    const db = openDb();
    reclaimStaleRunning(db);
    log.info('worker OK');
    if (treatHoursClosed()) {
        log.warn('worker: TEST_TREAT_HOURS_CLOSED=1 is set, every hour counts as closed (test only, never use in production).');
    }

    // Independent heartbeat timer — never coupled to the tick body. It writes
    // the /tmp/heartbeat file (compose healthcheck) AND a best-effort app_config
    // status row (status derived from whether a job is currently running).
    heartbeatTimer = startHeartbeat(db);

    // Non-overlapping poll loop.
    async function loop() {
        if (stopping) {
            return;
        }
        try {
            await tickOnce(db);
        } catch (err) {
            log.error('worker: tick error:', err.message);
        } finally {
            if (!stopping) {
                pollTimer = setTimeout(loop, POLL_MS);
            }
        }
    }
    loop();

    // Register signal handlers only on real boot (inside start()), so requiring
    // the module in tests registers none.
    process.on('SIGTERM', () => shutdownWorker(db, 'SIGTERM'));
    process.on('SIGINT', () => shutdownWorker(db, 'SIGINT'));
}

// Only auto-start when run as the entrypoint; requiring the module (tests) does not.
if (require.main === module) {
    start();
}

module.exports = {
    capOutput,
    writeTerminal,
    reclaimStaleRunning,
    runClaimedJob,
    tickOnce,
    startHeartbeat,
    writeWorkerStatus,
    shutdownWorker,
    OUTPUT_CAP_BYTES,
};
