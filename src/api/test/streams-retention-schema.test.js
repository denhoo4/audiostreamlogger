/**
 * Schema coverage for the additive per-stream retention override
 * (streams.retention_hours): fresh DB has the column, a legacy table migrates in
 * place with existing rows staying NULL, and a second applySchema is idempotent.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { applySchema, migrateStreamsRetention } = require('../db/schema');
let tmpDir;
before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-retention-schema-'));
});
after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
});
const cols = (db) =>
    db.prepare('PRAGMA table_info(streams)').all().map((c) => c.name);
test('a fresh DB has a nullable retention_hours column on streams', () => {
    const db = new DatabaseSync(path.join(tmpDir, 'fresh.db'));
    applySchema(db);
    assert.ok(cols(db).includes('retention_hours'));
    db.close();
});
test('an existing streams table migrates in place; rows stay NULL; idempotent', () => {
    const db = new DatabaseSync(path.join(tmpDir, 'legacy.db'));
    applySchema(db);
    db.exec('ALTER TABLE streams RENAME TO streams_new');
    db.exec(
        'CREATE TABLE streams (id INTEGER PRIMARY KEY, country TEXT, name TEXT, folder TEXT UNIQUE, url TEXT)'
    );
    db.exec(
        "INSERT INTO streams (country, name, folder, url) VALUES ('NL','A','a','https://a.example')"
    );
    db.exec('DROP TABLE streams_new');
    assert.ok(!cols(db).includes('retention_hours'));
    migrateStreamsRetention(db);
    migrateStreamsRetention(db);
    assert.ok(cols(db).includes('retention_hours'));
    const row = db.prepare('SELECT * FROM streams').get();
    assert.strictEqual(row.folder, 'a');
    assert.strictEqual(row.retention_hours, null);
    db.close();
});
