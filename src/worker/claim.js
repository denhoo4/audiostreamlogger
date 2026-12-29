/**
 * Single-job claim with a queue of one job per type.
 *
 * The worker runs one job at a time and ticks never overlap, so at the start of a
 * tick nothing is `running`. The oldest pending job is claimed. Pending jobs of
 * other types stay pending and run on the next ticks, oldest first: a long job no
 * longer cancels the hourly run of another type (the cleaner did not run for 17
 * hours because of that). Only a second pending job of a type that is already
 * waiting is marked `skipped` ("skipped, busy"), so the queue never holds more than
 * one job per type.
 */
const { withBusyRetry } = require('./db');

/**
 * Pure tick plan. `pending` is the oldest-first list of pending job rows.
 *   []               -> { claim: null, skip: [] }
 *   [A1, B2, C3]     -> { claim: 1, skip: [] }     (B and C wait)
 *   [A1, B2, A3, B4] -> { claim: 1, skip: [3, 4] } (duplicates of a waiting type)
 */
function planTick({ pending }) {
    if (pending.length === 0) return { claim: null, skip: [] };
    const seen = new Set();
    const skip = [];
    for (const job of pending) {
        if (seen.has(job.type)) {
            skip.push(job.id);
        }
        seen.add(job.type);
    }
    return { claim: pending[0].id, skip };
}

/**
 * Apply the plan effectfully. Skips are written FIRST so that even if the claim
 * then fails to land, the extra pendings are already resolved and will not be
 * re-run on a later tick (AC-5 "not executed later"). Every write routes through
 * withBusyRetry so a transient api lock does not drop a skip or a claim.
 *
 * Returns the claimed job id if the claim actually landed (changes === 1), else
 * null (lost a race / manual DB poke -> treat as idle, retry next tick).
 */
function applyPlan(db, plan) {
    const skipStmt = db.prepare(
        "UPDATE jobs SET status='skipped', output='skipped, busy', finished_at=datetime('now') WHERE id=? AND status='pending'"
    );
    for (const id of plan.skip) {
        withBusyRetry(() => skipStmt.run(id));
    }

    if (plan.claim === null) return null;

    const claimStmt = db.prepare(
        "UPDATE jobs SET status='running', started_at=datetime('now') WHERE id=? AND status='pending'"
    );
    const result = withBusyRetry(() => claimStmt.run(plan.claim));
    return result.changes === 0 ? null : plan.claim;
}

module.exports = { planTick, applyPlan };
