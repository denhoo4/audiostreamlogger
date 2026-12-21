/**
 * The api and the recorder ship their own copy of the resolvers (separate Docker
 * build contexts). This test keeps them identical. It is skipped while the
 * recorder copy does not exist (it is added with the recorder feature).
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const API = path.join(__dirname, '../lib/resolvers');
const REC = path.join(__dirname, '../../recorder/resolvers');
for (const file of ['index.js', 'hls.js', 'npo.js']) {
    const rec = path.join(REC, file);
    test(`resolvers/${file} is identical in api and recorder`, { skip: !fs.existsSync(rec) && 'recorder copy not present yet' }, () => {
        assert.strictEqual(fs.readFileSync(rec, 'utf8'), fs.readFileSync(path.join(API, file), 'utf8'));
    });
}
