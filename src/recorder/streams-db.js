// streams-db.js (recorder)
const { DatabaseSync } = require('node:sqlite');
// Fixed mount path in the container; an env override exists only so tests can
// point the read-only reads at a temp DB (mirrors the worker's DB_PATH override).
const DB_PATH = process.env.DB_PATH || '/usr/src/app/data/app.db';
const SERVICE_NAME = 'recorder';
// Columns of the pre-video schema; used when the api has not migrated yet.
const LEGACY_SQL = 'SELECT country, name, folder, url, codec, bitrate_kbps, bit_depth FROM streams';
// Video-aware read: derived audio rows (derived_from set) are never recorded on
// their own, the video process writes their files; their folder is exposed on
// the video row as audio_folder.
const VIDEO_SQL = `SELECT s.id, s.country, s.name, s.folder, s.url, s.codec, s.bitrate_kbps, s.bit_depth,
        s.kind, s.source_type, s.resolver_config, s.derived_from,
        (SELECT d.folder FROM streams d WHERE d.derived_from = s.id LIMIT 1) AS audio_folder
   FROM streams s WHERE s.derived_from IS NULL`;
// Newest schema: also reads the recorder-owned resolver state. A recorder that
// starts before the api migration falls through to VIDEO_SQL, then LEGACY_SQL.
const STATE_SQL = VIDEO_SQL.replace('s.derived_from,', 's.derived_from, s.resolver_state,');

function parseConfig(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string' || raw === '') return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

// Like readStreams() but tells a failed read apart from an empty table, so a
// caller that acts on ABSENCE (the removed-stream reaper) never treats a DB
// hiccup as "every stream was deleted".
function readStreamsResult() {
  try {
    const db = new DatabaseSync(DB_PATH, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      let rows;
      const shape = (r) => ({
        ...r,
        kind: r.kind || 'audio',
        source_type: r.source_type || 'hls',
        resolver_config: parseConfig(r.resolver_config),
        resolver_state: parseConfig(r.resolver_state),
      });
      try {
        rows = db.prepare(STATE_SQL).all().map(shape);
      } catch {
        try {
          // No resolver_state column yet (api not migrated): video columns only.
          rows = db.prepare(VIDEO_SQL).all().map(shape);
        } catch {
          // Old schema (no kind/derived_from columns yet): behave exactly as before.
          rows = db.prepare(LEGACY_SQL).all();
        }
      }
      return { ok: true, streams: rows };
    } finally {
      db.close();
    }
  } catch (err) {
    console.error(`${SERVICE_NAME}: streams DB not ready, using empty stream list this tick:`, err.message);
    return { ok: false, streams: [] };
  }
}
function readStreams() {
  return readStreamsResult().streams;
}
// Read the recorder schedule minute from the shared DB (read-only), mirroring
// readStreams()' not-ready posture (NFR-4): open the :ro handle, SELECT the
// app_config row, parse + validate 0..59, return a number. On a not-ready DB,
// a missing row, or an out-of-range/non-integer value, log and return the safe
// default 0 (NEVER process.exit) — the recorder's 5-minute re-read timer then
// self-corrects once the real value is available.
function readRecorderMinute() {
  try {
    const db = new DatabaseSync(DB_PATH, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      const row = db.prepare(
        "SELECT value FROM app_config WHERE key = 'recorder_minute'"
      ).get();
      if (!row) {
        console.error(`${SERVICE_NAME}: recorder_minute not set in app_config, using default minute 0.`);
        return 0;
      }
      const minute = Number(row.value);
      if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
        console.error(`${SERVICE_NAME}: recorder_minute value ${JSON.stringify(row.value)} is not an integer 0..59, using default minute 0.`);
        return 0;
      }
      return minute;
    } finally {
      db.close();
    }
  } catch (err) {
    console.error(`${SERVICE_NAME}: config DB not ready, using default recorder minute 0 this read:`, err.message);
    return 0;
  }
}

module.exports = { readStreams, readStreamsResult, readRecorderMinute };
