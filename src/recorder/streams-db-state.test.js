// resolver_state: three read tiers (new columns, video columns, legacy) and the saveResolverState write.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const TMP = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rec-state-')), 'app.db');
process.env.DB_PATH = TMP;
const { readStreams } = require('./streams-db');
const recordingsDb = require('./recordings-db');

function build(extraCols) {
    fs.rmSync(TMP, { force: true });
    const db = new DatabaseSync(TMP);
    db.exec(`CREATE TABLE streams (id INTEGER PRIMARY KEY, country TEXT, name TEXT, folder TEXT, url TEXT, codec TEXT NOT NULL DEFAULT 'mp3',
        bitrate_kbps INTEGER, bit_depth INTEGER${extraCols})`);
    return db;
}
const VIDEO_COLS = ", kind TEXT NOT NULL DEFAULT 'audio', source_type TEXT NOT NULL DEFAULT 'hls', resolver_config TEXT, derived_from INTEGER";

test('newest schema: resolver_state is parsed', () => {
    const db = build(`${VIDEO_COLS}, resolver_state TEXT`);
    db.prepare("INSERT INTO streams (country,name,folder,url,resolver_state) VALUES ('NL','A','a','https://x/a', ?)").run(JSON.stringify({ v: 1, mode: 'dynamic', failures: 2 }));
    db.prepare("INSERT INTO streams (country,name,folder,url,resolver_state) VALUES ('NL','B','b','https://x/b', 'garbage')").run();
    db.close();
    const rows = readStreams();
    assert.deepStrictEqual(rows[0].resolver_state, { v: 1, mode: 'dynamic', failures: 2 });
    assert.strictEqual(rows[1].resolver_state, null);
    assert.strictEqual(rows[0].kind, 'audio');
});
test('recorder starting before the api migration: video columns without resolver_state still read', () => {
    const db = build(VIDEO_COLS);
    db.prepare("INSERT INTO streams (country,name,folder,url,kind) VALUES ('NL','V','v','https://x/v','video')").run();
    db.close();
    const rows = readStreams();
    assert.strictEqual(rows.length, 1);
    assert.deepStrictEqual([rows[0].kind, rows[0].resolver_state], ['video', null]);
});
test('legacy schema still reads', () => {
    const db = build('');
    db.prepare("INSERT INTO streams (country,name,folder,url) VALUES ('NL','L','l','https://x/l')").run();
    db.close();
    assert.strictEqual(readStreams()[0].folder, 'l');
});
test('saveResolverState writes by folder and can clear', () => {
    const db = build(`${VIDEO_COLS}, resolver_state TEXT`);
    db.prepare("INSERT INTO streams (country,name,folder,url) VALUES ('NL','A','a','https://x/a')").run();
    db.prepare("INSERT INTO streams (id,country,name,folder,url,derived_from) VALUES (9,'NL','A (audio)','a-audio','https://x/a',1)").run();
    recordingsDb.saveResolverState(db, { folder: 'a', state: { v: 1, failures: 3 } });
    assert.deepStrictEqual(JSON.parse(db.prepare("SELECT resolver_state s FROM streams WHERE folder='a'").get().s), { v: 1, failures: 3 });
    assert.strictEqual(db.prepare("SELECT resolver_state s FROM streams WHERE folder='a-audio'").get().s, null);
    recordingsDb.saveResolverState(db, { folder: 'a', state: null });
    assert.strictEqual(db.prepare("SELECT resolver_state s FROM streams WHERE folder='a'").get().s, null);
    db.close();
});
