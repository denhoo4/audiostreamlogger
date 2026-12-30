const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { withBusyRetry } = require('./recordings-db');

test('withBusyRetry retries a real lock, which node:sqlite reports only by errcode', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'busy-')), 'busy.db');
    const holder = new DatabaseSync(file);
    const writer = new DatabaseSync(file);
    holder.exec('CREATE TABLE t (x); BEGIN IMMEDIATE');
    writer.exec('PRAGMA busy_timeout = 0');
    let attempts = 0;
    withBusyRetry(() => {
        attempts += 1;
        if (attempts === 2) holder.exec('COMMIT');
        writer.exec('INSERT INTO t VALUES (1)');
    });
    assert.strictEqual(attempts, 2);
    writer.close();
    holder.close();
});
