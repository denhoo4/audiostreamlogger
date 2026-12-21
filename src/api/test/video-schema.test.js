/**
 * Video logger schema (FEAT-001 T1.1): additive, idempotent migration of an
 * existing audio-only database. Audio rows must stay untouched.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { DatabaseSync } = require('node:sqlite');
const { applySchema } = require('../db/schema');
// Pre-change DDL (base commit 848aeb5), kept here as the "existing production DB".
const OLD_STREAMS = `
CREATE TABLE streams (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  country    TEXT NOT NULL CHECK (length(country) = 2),
  name       TEXT NOT NULL,
  folder     TEXT NOT NULL UNIQUE,
  url        TEXT NOT NULL,
  sort_order INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  codec TEXT NOT NULL DEFAULT 'mp3',
  bitrate_kbps INTEGER,
  bit_depth INTEGER,
  retention_hours INTEGER
);`;
const OLD_RECORDINGS = `
CREATE TABLE recordings (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  stream_folder    TEXT    NOT NULL,
  date             TEXT    NOT NULL,
  hour             TEXT    NOT NULL,
  file_path        TEXT    NOT NULL,
  status           TEXT    NOT NULL
                     CHECK (status IN ('recording','complete','partial','missing')),
  duration_seconds REAL,
  size_bytes       INTEGER,
  segment_count    INTEGER NOT NULL DEFAULT 1,
  gap_seconds      INTEGER,
  has_silence      INTEGER NOT NULL DEFAULT 0 CHECK (has_silence IN (0,1)),
  created_at       TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (stream_folder, date, hour)
);`;
function oldDb() {
    const db = new DatabaseSync(':memory:');
    db.exec(OLD_STREAMS);
    db.exec(OLD_RECORDINGS);
    db.exec(
        "INSERT INTO streams (country,name,folder,url,sort_order,retention_hours) VALUES ('NL','Radio 2','radio2','https://x/a.m3u8',1,48),('NL','3FM','3fm','https://x/b.m3u8',2,NULL)"
    );
    db.exec(
        "INSERT INTO recordings (stream_folder,date,hour,file_path,status,duration_seconds,size_bytes) VALUES ('radio2','2026-10-23','10','/a/radio2-2026-10-23-10.mp3','complete',3600,1000)"
    );
    return db;
}
const cols = (db, t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
const snapshot = (db) => db.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all().map((r) => ({ ...r }));
test('fresh DB has the video columns with audio/hls defaults', () => {
    const db = new DatabaseSync(':memory:');
    applySchema(db);
    for (const c of ['kind', 'source_type', 'resolver_config', 'derived_from', 'video_container', 'probe_json']) {
        assert.ok(cols(db, 'streams').includes(c), `streams.${c}`);
    }
    for (const c of ['width', 'height', 'video_codec', 'av_offset_ms']) {
        assert.ok(cols(db, 'recordings').includes(c), `recordings.${c}`);
    }
    db.exec("INSERT INTO streams (country,name,folder,url) VALUES ('NL','A','a','https://x/a')");
    const row = db.prepare('SELECT kind, source_type, resolver_config, derived_from FROM streams').get();
    assert.strictEqual(row.kind, 'audio');
    assert.strictEqual(row.source_type, 'hls');
    assert.strictEqual(row.resolver_config, null);
    assert.strictEqual(row.derived_from, null);
});
test('kind and source_type CHECKs reject unknown values', () => {
    const db = new DatabaseSync(':memory:');
    applySchema(db);
    assert.throws(() => db.exec("INSERT INTO streams (country,name,folder,url,kind) VALUES ('NL','A','a','u','radio')"));
    assert.throws(() => db.exec("INSERT INTO streams (country,name,folder,url,source_type) VALUES ('NL','A','b','u','ftp')"));
    db.exec("INSERT INTO streams (country,name,folder,url,kind,source_type) VALUES ('NL','V','v','u','video','npo')");
});
test('old-DDL DB migrates in place, twice, audio rows unchanged', () => {
    const db = oldDb();
    const before = db.prepare('SELECT id,country,name,folder,url,sort_order,codec,bitrate_kbps,retention_hours FROM streams ORDER BY id').all().map((r) => ({ ...r }));
    const recBefore = db.prepare('SELECT * FROM recordings').all().map((r) => ({ ...r }));
    applySchema(db);
    const after1 = snapshot(db);
    applySchema(db);
    assert.deepStrictEqual(snapshot(db), after1, 'second run is a no-op');
    const after = db.prepare('SELECT id,country,name,folder,url,sort_order,codec,bitrate_kbps,retention_hours FROM streams ORDER BY id').all().map((r) => ({ ...r }));
    assert.deepStrictEqual(after, before);
    for (const r of db.prepare('SELECT kind, source_type, derived_from FROM streams').all()) {
        assert.strictEqual(r.kind, 'audio');
        assert.strictEqual(r.source_type, 'hls');
        assert.strictEqual(r.derived_from, null);
    }
    const rec = db.prepare('SELECT * FROM recordings').all().map((r) => ({ ...r }));
    assert.strictEqual(rec.length, recBefore.length);
    for (const k of Object.keys(recBefore[0])) assert.strictEqual(rec[0][k], recBefore[0][k], k);
    assert.strictEqual(rec[0].width, null);
    assert.strictEqual(rec[0].av_offset_ms, null);
});
test('a half-applied migration self-heals', () => {
    const db = oldDb();
    db.exec("ALTER TABLE streams ADD COLUMN kind TEXT NOT NULL DEFAULT 'audio' CHECK (kind IN ('audio','video'))");
    db.exec('ALTER TABLE recordings ADD COLUMN width INTEGER');
    applySchema(db);
    assert.ok(cols(db, 'streams').includes('probe_json'));
    assert.ok(cols(db, 'recordings').includes('av_offset_ms'));
});
