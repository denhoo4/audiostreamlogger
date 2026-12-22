/**
 * The api and the recorder ship their own copy of the resolvers (separate Docker
 * build contexts). This test keeps EVERY file identical and fails when a file
 * exists on one side only.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const API = path.join(__dirname, '../lib/resolvers');
const REC = path.join(__dirname, '../../recorder/resolvers');
const list = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.js')) : []);
const files = [...new Set([...list(API), ...list(REC)])].sort();
test('resolver directories list the same files', () => {
    assert.deepStrictEqual(list(API).sort(), list(REC).sort());
    assert.ok(files.length >= 8);
});
for (const file of files) {
    test(`resolvers/${file} is identical in api and recorder`, () => {
        assert.strictEqual(fs.readFileSync(path.join(REC, file), 'utf8'), fs.readFileSync(path.join(API, file), 'utf8'));
    });
}
