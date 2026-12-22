#!/usr/bin/env node
// Builds a PRE-change app.db (schema of commit 848aeb5, before the video
// logger) in /tmp/asl-videotest/data with two audio streams, recordings and a
// finished job, and writes a snapshot of those rows to /tmp/asl-videotest/
// old-snapshot.json. e2e-video-checks.mjs then proves the migration left them
// unchanged. TEST ONLY: refuses any path outside /tmp/asl-videotest.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const ROOT = /^\/tmp\/asl-videotest(-[a-z0-9]+)*$/.test(process.argv[2] || '') ? process.argv[2] : '/tmp/asl-videotest';
const OLD_COMMIT = '848aeb5';
const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
if (process.argv[2] && process.argv[2] !== ROOT) {
    console.error(`refusing root ${process.argv[2]}`);
    process.exit(2);
}
const dbFile = path.join(ROOT, 'data', 'app.db');
if (fs.existsSync(dbFile)) {
    console.error(`${dbFile} exists; refusing to overwrite`);
    process.exit(2);
}
const oldSchemaFile = path.join(ROOT, 'old-schema.cjs');
fs.writeFileSync(oldSchemaFile, execFileSync('git', ['-C', REPO, 'show', `${OLD_COMMIT}:src/api/db/schema.js`], { encoding: 'utf8' }));
const { applySchema } = createRequire(import.meta.url)(oldSchemaFile);
const db = new DatabaseSync(dbFile);
db.exec('PRAGMA journal_mode = DELETE');
applySchema(db);
const cols = db.prepare('PRAGMA table_info(streams)').all().map((c) => c.name);
if (cols.includes('kind')) throw new Error('old schema unexpectedly has streams.kind');
const ins = db.prepare('INSERT INTO streams (country, name, folder, url, sort_order, codec, bitrate_kbps) VALUES (?,?,?,?,?,?,?)');
ins.run('NL', 'Old Audio One', 'old-one', 'http://host.docker.internal:1/one.mp3', 1, 'mp3', 160);
ins.run('NL', 'Old Audio Two', 'old-two', 'http://host.docker.internal:1/two.mp3', 2, 'mp3', 128);
const rec = db.prepare("INSERT INTO recordings (stream_folder, date, hour, file_path, status, duration_seconds, size_bytes, segment_count, gap_seconds, has_silence) VALUES (?,?,?,?,?,?,?,?,?,?)");
rec.run('old-one', '2026-01-01', '10', '/usr/src/app/audio/old-one/old-one-2026-01-01-10.mp3', 'complete', 3600, 57600000, 1, 0, 0);
rec.run('old-two', '2026-01-01', '11', '/usr/src/app/audio/old-two/old-two-2026-01-01-11.mp3', 'partial', 1800, 28800000, 2, 12, 1);
db.exec("INSERT INTO jobs (type, trigger_source, status, output, finished_at) VALUES ('cleaner','schedule','done','old job',datetime('now'))");
db.exec("INSERT INTO schedules (type, enabled, frequency, minute, hour, day_of_week) VALUES ('cleaner',1,'daily',5,3,0),('peakfilegenerator',1,'hourly',10,0,0),('reconcile',1,'weekly',0,4,1)");
const snap = {
    streams: db.prepare('SELECT * FROM streams ORDER BY id').all(),
    recordings: db.prepare('SELECT * FROM recordings ORDER BY id').all(),
    jobs: db.prepare('SELECT * FROM jobs ORDER BY id').all(),
    schedules: db.prepare('SELECT * FROM schedules ORDER BY type').all(),
};
db.close();
fs.rmSync(oldSchemaFile);
fs.writeFileSync(path.join(ROOT, 'old-snapshot.json'), JSON.stringify(snap, null, 1));
console.log(`old-schema DB created: ${snap.streams.length} streams, ${snap.recordings.length} recordings, ${snap.jobs.length} jobs, ${snap.schedules.length} schedules`);
