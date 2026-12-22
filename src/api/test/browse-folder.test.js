/**
 * Coverage for browse.folderContent: the per-folder audio scan that feeds the
 * /settings2 browse tree lists .mp3/.opus/.aac/.flac hours (not only .mp3).
 * Pure-ish fs scan over a temp dir — no DB, no server.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const { applySchema } = require('../db/schema');

let tmpDir;
let folderPath;
let db;
let folderContent;
let mergeLogs;
let historyFolders;

before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-browse-'));
    folderPath = path.join(tmpDir, 'radio1');
    fs.mkdirSync(folderPath, { recursive: true });

    // browse.js pulls in services/streams, which opens the shared DB at module
    // load — inject a temp DB via the require.cache pattern before requiring it.
    db = new DatabaseSync(path.join(tmpDir, 'app.db'));
    db.exec('PRAGMA journal_mode = DELETE');
    db.exec('PRAGMA busy_timeout = 5000');
    const dbModulePath = require.resolve('../db');
    require.cache[dbModulePath] = {
        id: dbModulePath,
        filename: dbModulePath,
        loaded: true,
        exports: db,
    };
    applySchema(db);
    ({ folderContent, mergeLogs, historyFolders } = require('../services/browse'));
});

after(() => {
    try {
        db.close();
    } catch {
        /* already closed */
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('folderContent returns {} for a folder that does not exist yet', async () => {
    const missing = path.join(tmpDir, 'nope');
    assert.deepStrictEqual(await folderContent(missing), {});
});

test('folderContent lists mp3, opus, aac, and flac recorded hours', async () => {
    fs.writeFileSync(path.join(folderPath, 'radio1-2026-10-23-09.mp3'), 'x');
    fs.writeFileSync(path.join(folderPath, 'radio1-2026-10-23-10.opus'), 'x');
    fs.writeFileSync(path.join(folderPath, 'radio1-2026-10-23-11.flac'), 'x');
    fs.writeFileSync(path.join(folderPath, 'radio1-2026-10-23-12.aac'), 'x');
    // Non-audio sidecars and still-unsupported extensions are ignored.
    fs.writeFileSync(path.join(folderPath, 'radio1-2026-10-23-09.json'), '{}');
    fs.writeFileSync(path.join(folderPath, 'radio1-2026-10-23-13.wav'), 'x');

    const tree = await folderContent(folderPath);
    const hours = tree['2026']['10']['23'];
    assert.ok(hours.includes('09'), 'mp3 hour listed');
    assert.ok(hours.includes('10'), 'opus hour listed');
    assert.ok(hours.includes('11'), 'flac hour listed');
    assert.ok(hours.includes('12'), 'aac hour listed (FEAT-001)');
    assert.ok(!hours.includes('13'), 'wav hour NOT listed (not allowlisted)');
    assert.strictEqual(hours.length, 4);

    // cleanup so the next test starts from a known tree.
    for (const f of fs.readdirSync(folderPath)) {
        fs.rmSync(path.join(folderPath, f), { recursive: true, force: true });
    }
});

test('folderContent lists only primary files and ignores a hidden .live dir', async () => {
    fs.writeFileSync(path.join(folderPath, 'radio1-2026-10-23-08.mp3'), 'x');
    // A legacy .live preview dir must no longer surface any hour.
    const liveDir = path.join(folderPath, '.live');
    fs.mkdirSync(liveDir, { recursive: true });
    fs.writeFileSync(path.join(liveDir, '2026-10-23-10.aac'), 'x');
    const tree = await folderContent(folderPath);
    assert.deepStrictEqual(tree['2026']['10']['23'], ['08']);
    for (const f of fs.readdirSync(folderPath)) {
        fs.rmSync(path.join(folderPath, f), { recursive: true, force: true });
    }
});
test('buildSettings2 shows a video stream once (derived audio row hidden)', async () => {
    const { buildSettings2 } = require('../services/browse');
    const { createStream } = require('../services/streams');
    createStream({ country: 'NL', name: 'Visual', folder: 'visual', url: 'https://x/live', kind: 'video' });
    const tree = await buildSettings2();
    const names = JSON.stringify(tree);
    assert.ok(names.includes('Visual'));
    assert.ok(!names.includes('Visual (audio)'));
});

test('mergeLogs unions the hours of two folders per day without duplicates', () => {
    const a = { 2026: { 10: { 22: ['09', '10'] } } };
    const b = { 2026: { 10: { 22: ['10', '11'], 23: ['01'] }, 11: { '01': ['00'] } } };
    const merged = mergeLogs(a, b);
    assert.deepStrictEqual(merged[2026][10][22].sort(), ['09', '10', '11']);
    assert.deepStrictEqual(merged[2026][10][23], ['01']);
    assert.deepStrictEqual(merged[2026][11], { '01': ['00'] });
    assert.deepStrictEqual(mergeLogs({}, {}), {});
});
test('historyFolders: a video stream scans its companion then legacy audio/<f>, an audio stream its own folder then the dormant companion', () => {
    const derived = new Map([[7, 'conv-audio']]);
    assert.deepStrictEqual(historyFolders({ id: 7, folder: 'conv', kind: 'video' }, derived), ['conv-audio', 'conv']);
    assert.deepStrictEqual(historyFolders({ id: 7, folder: 'conv', kind: 'audio' }, derived), ['conv', 'conv-audio']);
    assert.deepStrictEqual(historyFolders({ id: 8, folder: 'plain', kind: 'audio' }, derived), ['plain']);
    assert.deepStrictEqual(historyFolders({ id: 9, folder: 'v', kind: 'video' }, derived), ['v-audio', 'v']);
});
