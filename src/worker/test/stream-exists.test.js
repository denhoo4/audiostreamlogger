const { test } = require('node:test');
const assert = require('node:assert');
const { DatabaseSync } = require('node:sqlite');
const { streamFolderExists } = require('../recordings-db');

test('streamFolderExists: true for a listed folder, false once deleted, true without a streams table', () => {
    const db = new DatabaseSync(':memory:');
    assert.strictEqual(streamFolderExists(db, 'a'), true, 'fails open on a schema error');
    db.exec('CREATE TABLE streams (id INTEGER PRIMARY KEY, folder TEXT)');
    db.prepare("INSERT INTO streams (folder) VALUES ('a')").run();
    assert.strictEqual(streamFolderExists(db, 'a'), true);
    assert.strictEqual(streamFolderExists(db, 'b'), false);
    db.prepare("DELETE FROM streams WHERE folder = 'a'").run();
    assert.strictEqual(streamFolderExists(db, 'a'), false);
});
