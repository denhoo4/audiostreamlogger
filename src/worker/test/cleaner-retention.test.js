const { test, before, after } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
// Per-stream retention override (streams.retention_hours): the cleaner applies
// each stream folder's own window, falling back to the global log_retention.
let tmpDir;
let audioDir;
let db;
let cleaner;
const HOUR = 3600 * 1000;
function touch(folder, name, ageHours) {
    const dir = path.join(audioDir, folder);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    fs.writeFileSync(file, 'x');
    const t = new Date(Date.now() - ageHours * HOUR);
    fs.utimesSync(file, t, t);
    return file;
}
before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-cleaner-ret-'));
    audioDir = path.join(tmpDir, 'audio');
    fs.mkdirSync(audioDir, { recursive: true });
    process.env.AUDIO_DIR = audioDir;
    cleaner = require('../handlers/cleaner');
    db = new DatabaseSync(path.join(tmpDir, 'app.db'));
    db.exec('CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.exec(
        'CREATE TABLE streams (id INTEGER PRIMARY KEY, folder TEXT UNIQUE, retention_hours INTEGER)'
    );
    db.prepare("INSERT INTO app_config (key, value) VALUES ('log_retention', '10')").run();
    db.prepare("INSERT INTO streams (folder, retention_hours) VALUES ('short', 2)").run();
    db.prepare("INSERT INTO streams (folder, retention_hours) VALUES ('long', 100)").run();
    db.prepare("INSERT INTO streams (folder, retention_hours) VALUES ('plain', NULL)").run();
});
after(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.AUDIO_DIR;
});
test('shorter override deletes more, longer keeps more, NULL/unknown use global', async () => {
    const shortOld = touch('short', 'a.mp3', 5); // > 2h, < 10h global
    const longOld = touch('long', 'b.mp3', 50); // < 100h, > 10h global
    const plainOld = touch('plain', 'c.mp3', 50); // NULL -> global 10h
    const plainFresh = touch('plain', 'd.mp3', 5);
    const unknownOld = touch('unknown', 'e.mp3', 50); // not a stream -> global
    const unknownFresh = touch('unknown', 'f.mp3', 5);
    const out = await cleaner.runCleaner(db);
    assert.ok(!fs.existsSync(shortOld), 'override shorter than global deletes');
    assert.ok(fs.existsSync(longOld), 'override longer than global keeps');
    assert.ok(!fs.existsSync(plainOld), 'NULL override uses global');
    assert.ok(fs.existsSync(plainFresh));
    assert.ok(!fs.existsSync(unknownOld), 'unknown folder uses global');
    assert.ok(fs.existsSync(unknownFresh));
    assert.match(out, /Retention override: short keeps 2 hour/);
});
test('an older schema without the column falls back to global everywhere', async () => {
    const old = new DatabaseSync(path.join(tmpDir, 'old.db'));
    old.exec('CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    old.exec('CREATE TABLE streams (id INTEGER PRIMARY KEY, folder TEXT UNIQUE)');
    old.prepare("INSERT INTO app_config VALUES ('log_retention', '10')").run();
    const f = touch('legacy', 'g.mp3', 50);
    await cleaner.runCleaner(old);
    assert.ok(!fs.existsSync(f));
    old.close();
});
