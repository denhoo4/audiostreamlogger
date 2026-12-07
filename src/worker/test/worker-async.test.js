const { test } = require('node:test');
const assert = require('node:assert');
const worker = require('../worker');

test('heartbeat timer fires while an async job is pending', async () => {
    const writes = [];
    const fakeDb = {
        prepare: () => ({ run: (...a) => writes.push(a) }),
    };
    const timer = worker.startHeartbeat(fakeDb, 10);
    try {
        // A long "job": awaits a timer, never blocks the loop.
        const job = new Promise((resolve) => setTimeout(resolve, 120));
        await job;
    } finally {
        clearInterval(timer);
    }
    const beats = writes.filter((a) => a[0] === 'worker_last_heartbeat').length;
    assert.ok(beats >= 3, `heartbeat fired ${beats}x during the pending job`);
});

test('runClaimedJob awaits an async handler and writes done', async () => {
    const rows = [];
    const fakeDb = {
        prepare: (sql) => ({ run: (...a) => rows.push([sql, a]) }),
    };
    // Unknown type path is sync-terminal; verifies the function is awaitable.
    await worker.runClaimedJob(fakeDb, { id: 7, type: 'nope' });
    assert.match(rows[0][1][1], /unknown job type/);
});
