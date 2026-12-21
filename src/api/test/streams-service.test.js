/**
 * Service-level coverage for streams.js ordering + reorder (FEAT-001). Uses the
 * temp-DB require.cache injection pattern from streams-routes.test.js, but
 * exercises the service functions directly instead of over HTTP:
 *
 *   - listStreams returns rows ordered by sort_order (then id);
 *   - createStream appends with the next sort_order;
 *   - reorderStreams reassigns sort_order by array index;
 *   - reorderStreams throws ReorderMismatchError when the id set does not match.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const { applySchema } = require('../db/schema');

let tmpDir;
let db;
let streams;

before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-streamsvc-'));
    const dbPath = path.join(tmpDir, 'app.db');
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = DELETE');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA foreign_keys = ON');

    const dbModulePath = require.resolve('../db');
    require.cache[dbModulePath] = {
        id: dbModulePath,
        filename: dbModulePath,
        loaded: true,
        exports: db,
    };

    applySchema(db);
    streams = require('../services/streams');
});

after(() => {
    try {
        db.close();
    } catch {
        /* already closed */
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
    db.exec('DELETE FROM streams');
});

function makeStream(suffix) {
    return streams.createStream({
        country: 'NL',
        name: `Stream ${suffix}`,
        folder: `stream_${suffix}`,
        url: `https://example.com/${suffix}`,
    });
}

test('createStream appends each new row with the next sort_order', () => {
    const a = makeStream('a');
    const b = makeStream('b');
    const c = makeStream('c');

    assert.strictEqual(a.sort_order, 1);
    assert.strictEqual(b.sort_order, 2);
    assert.strictEqual(c.sort_order, 3);
});

test('listStreams returns rows ordered by sort_order', () => {
    const a = makeStream('a');
    const b = makeStream('b');
    const c = makeStream('c');

    // Scramble the stored sort_order so plain id-order would differ.
    db.prepare('UPDATE streams SET sort_order = ? WHERE id = ?').run(30, a.id);
    db.prepare('UPDATE streams SET sort_order = ? WHERE id = ?').run(10, b.id);
    db.prepare('UPDATE streams SET sort_order = ? WHERE id = ?').run(20, c.id);

    const folders = streams.listStreams().map((s) => s.folder);
    assert.deepStrictEqual(folders, ['stream_b', 'stream_c', 'stream_a']);
});

test('reorderStreams reassigns sort_order by array index', () => {
    const a = makeStream('a');
    const b = makeStream('b');
    const c = makeStream('c');

    streams.reorderStreams([c.id, a.id, b.id]);

    const rows = streams.listStreams();
    assert.deepStrictEqual(
        rows.map((s) => s.id),
        [c.id, a.id, b.id]
    );
    assert.deepStrictEqual(
        rows.map((s) => s.sort_order),
        [0, 1, 2]
    );
});

test('reorderStreams throws ReorderMismatchError on a wrong-length id set', () => {
    const a = makeStream('a');
    makeStream('b');

    assert.throws(
        () => streams.reorderStreams([a.id]),
        streams.ReorderMismatchError
    );
});

test('reorderStreams throws ReorderMismatchError on an unknown id', () => {
    const a = makeStream('a');
    const b = makeStream('b');

    assert.throws(
        () => streams.reorderStreams([a.id, b.id + 999]),
        streams.ReorderMismatchError
    );
});

test('reorderStreams throws ReorderMismatchError on a duplicate id', () => {
    const a = makeStream('a');
    makeStream('b');

    assert.throws(
        () => streams.reorderStreams([a.id, a.id]),
        streams.ReorderMismatchError
    );
});

// --- per-stream recording quality (FEAT-001) ------------------------------

test('createStream fills the mp3 default when quality fields are omitted (AC-12)', () => {
    const row = makeStream('default');
    assert.strictEqual(row.codec, 'mp3');
    assert.strictEqual(row.bitrate_kbps, 160);
    assert.strictEqual(row.bit_depth, null);
});

test('createStream persists an explicit lossy quality combo', () => {
    const row = streams.createStream({
        country: 'NL',
        name: 'Opus',
        folder: 'opus_one',
        url: 'https://example.com/opus',
        codec: 'opus',
        bitrate_kbps: 128,
        bit_depth: null,
    });
    assert.strictEqual(row.codec, 'opus');
    assert.strictEqual(row.bitrate_kbps, 128);
    assert.strictEqual(row.bit_depth, null);
});

test('createStream persists an explicit lossless quality combo', () => {
    const row = streams.createStream({
        country: 'NL',
        name: 'Flac',
        folder: 'flac_one',
        url: 'https://example.com/flac',
        codec: 'flac',
        bitrate_kbps: null,
        bit_depth: 24,
    });
    assert.strictEqual(row.codec, 'flac');
    assert.strictEqual(row.bitrate_kbps, null);
    assert.strictEqual(row.bit_depth, 24);
});

test('updateStream persists a changed quality combo and reads it back', () => {
    const created = makeStream('upd');
    const updated = streams.updateStream(created.id, {
        country: 'NL',
        name: 'Updated',
        folder: 'stream_upd',
        url: 'https://example.com/upd',
        codec: 'flac',
        bit_depth: 16,
    });
    assert.strictEqual(updated.codec, 'flac');
    assert.strictEqual(updated.bit_depth, 16);
    assert.strictEqual(updated.bitrate_kbps, null);

    const readBack = streams.getStream(created.id);
    assert.strictEqual(readBack.codec, 'flac');
    assert.strictEqual(readBack.bit_depth, 16);
});
test('retention_hours defaults to NULL, persists, is kept on undefined and cleared on null', () => {
    const base = {
        country: 'NL',
        name: 'Ret',
        folder: 'ret_one',
        url: 'https://example.com/ret',
    };
    const created = streams.createStream(base);
    assert.strictEqual(created.retention_hours, null);
    const set = streams.updateStream(created.id, { ...base, retention_hours: 48 });
    assert.strictEqual(set.retention_hours, 48);
    const kept = streams.updateStream(created.id, { ...base });
    assert.strictEqual(kept.retention_hours, 48);
    const cleared = streams.updateStream(created.id, { ...base, retention_hours: null });
    assert.strictEqual(cleared.retention_hours, null);
    const withValue = streams.createStream({ ...base, folder: 'ret_two', retention_hours: 6 });
    assert.strictEqual(streams.getStreamByFolder('ret_two').retention_hours, 6);
    assert.strictEqual(withValue.retention_hours, 6);
});
test('video stream: createStream makes the pair in one transaction, rename keeps derived in step, delete removes both', () => {
    db.exec('DELETE FROM streams');
    const v = streams.createStream({ country: 'NL', name: 'Vis', folder: 'vis', url: 'https://x/live', kind: 'video', retention_hours: 12 });
    assert.strictEqual(v.derived.folder, 'vis-audio');
    assert.strictEqual(streams.getDerivedStream(v.id).folder, 'vis-audio');
    // a clash on the derived folder leaves nothing behind
    streams.createStream({ country: 'NL', name: 'Taken', folder: 'zzz-audio', url: 'https://x/t' });
    assert.throws(() => streams.createStream({ country: 'NL', name: 'Zzz', folder: 'zzz', url: 'https://x/z', kind: 'video' }), streams.DuplicateFolderError);
    assert.strictEqual(streams.getStreamByFolder('zzz'), undefined);
    const u = streams.updateStream(v.id, { country: 'NL', name: 'Vis2', folder: 'vis2', url: 'https://x/live2', source_type: 'hls' });
    assert.strictEqual(u.folder, 'vis2');
    assert.strictEqual(u.retention_hours, 12, 'undefined keeps the override');
    assert.strictEqual(u.codec, 'aac');
    const d = streams.getDerivedStream(v.id);
    assert.deepStrictEqual([d.folder, d.name, d.url], ['vis2-audio', 'Vis2 (audio)', 'https://x/live2']);
    assert.strictEqual(streams.deleteStream(v.id), true);
    assert.strictEqual(streams.getDerivedStream(v.id), undefined);
});
