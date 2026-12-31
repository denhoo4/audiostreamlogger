/**
 * Idempotent schema creation for the api's SQLite database.
 *
 * applySchema(db) runs `CREATE TABLE IF NOT EXISTS` for each table. Each
 * table's DDL is kept as a separate string so a future table (e.g. a
 * `recordings` table or config rows) is a localized add here rather than a
 * rewrite.
 *
 * `streams.country` holds an ISO 3166-1 alpha-2 code (e.g. 'NL'), never a full
 * name. The `CHECK (length(country) = 2)` is a cheap shape backstop only; the
 * authoritative membership + uppercase rule lives in lib/validate-stream.js
 * (see design §2.3).
 */

const STREAMS_TABLE = `
CREATE TABLE IF NOT EXISTS streams (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  country    TEXT NOT NULL CHECK (length(country) = 2),
  name       TEXT NOT NULL,
  folder     TEXT NOT NULL UNIQUE,
  url        TEXT NOT NULL,
  sort_order INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

const USERS_TABLE = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

const JOBS_TABLE = `
CREATE TABLE IF NOT EXISTS jobs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  type           TEXT    NOT NULL CHECK (type IN ('cleaner','peakfilegenerator','reconcile','videofinalize')),
  trigger_source TEXT    NOT NULL CHECK (trigger_source IN ('manual','schedule')),
  status         TEXT    NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','running','done','failed','skipped')),
  output         TEXT    NOT NULL DEFAULT '',
  created_at     TEXT    NOT NULL DEFAULT (datetime('now')),
  started_at     TEXT,
  finished_at    TEXT
);
`;

const JOBS_STATUS_CREATED_INDEX = `
CREATE INDEX IF NOT EXISTS idx_jobs_status_created ON jobs (status, created_at, id);
`;

const JOBS_CREATED_INDEX = `
CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs (created_at, id);
`;

const SCHEDULES_TABLE = `
CREATE TABLE IF NOT EXISTS schedules (
  type        TEXT    PRIMARY KEY CHECK (type IN ('cleaner','peakfilegenerator','reconcile','videofinalize')),
  enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  frequency   TEXT    NOT NULL DEFAULT 'hourly'
                CHECK (frequency IN ('hourly','daily','weekly')),
  minute      INTEGER NOT NULL DEFAULT 0  CHECK (minute BETWEEN 0 AND 59),
  hour        INTEGER NOT NULL DEFAULT 0  CHECK (hour BETWEEN 0 AND 23),
  day_of_week INTEGER NOT NULL DEFAULT 0  CHECK (day_of_week BETWEEN 0 AND 6),
  last_run_at TEXT
);
`;

const APP_CONFIG_TABLE = `
CREATE TABLE IF NOT EXISTS app_config (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

// One row per (stream_folder, date, hour) hour-slot (design_decisions.table_grain):
// .partN segments fold into the single hour row via segment_count + aggregate
// size_bytes/duration_seconds. stream_folder is the stable on-disk key, NOT a FK
// to streams.id (design_decisions.key_choice) — files/rows outlive a deleted or
// renamed stream, so per-stream queries lean on the index below instead.
const RECORDINGS_TABLE = `
CREATE TABLE IF NOT EXISTS recordings (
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
);
`;

// Persisted de-duplication state for the notifications (notify/monitor.js):
// one row per incident key, so an api restart never re-sends an alert. An
// incident is "open" while resolved_at IS NULL; one-shot kinds are inserted
// already resolved.
const NOTIFICATION_INCIDENTS_TABLE = `
CREATE TABLE IF NOT EXISTS notification_incidents (
  key         TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  opened_at   TEXT NOT NULL,
  notified_at TEXT,
  resolved_at TEXT,
  last_detail TEXT
);
`;

// The messages of the notification center and, per channel, what became of them
// (notify/outbox.js). Kept for 30 days.
const NOTIFICATIONS_TABLE = `
CREATE TABLE IF NOT EXISTS notifications (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  kind       TEXT NOT NULL,
  op         TEXT NOT NULL,
  text       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS notification_deliveries (
  notification_id INTEGER NOT NULL,
  channel         TEXT    NOT NULL,
  status          TEXT    NOT NULL CHECK (status IN ('pending','sent','failed')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  sent_at         TEXT,
  error           TEXT,
  PRIMARY KEY (notification_id, channel)
);
`;
const RECORDINGS_FOLDER_DATE_INDEX = `
CREATE INDEX IF NOT EXISTS idx_recordings_folder_date ON recordings (stream_folder, date);
`;

const RECORDINGS_DATE_INDEX = `
CREATE INDEX IF NOT EXISTS idx_recordings_date ON recordings (date);
`;

/**
 * Guarded in-place migration for the additive `streams.sort_order` column.
 *
 * db/schema.js is otherwise 100% `CREATE TABLE IF NOT EXISTS`; this is the one
 * migration helper. It reads `PRAGMA table_info(streams)` and only when a
 * `sort_order` column is absent does it `ALTER TABLE streams ADD COLUMN
 * sort_order INTEGER` and backfill `sort_order = id` for existing rows. A
 * second call is a no-op (the column is present), so applySchema stays
 * idempotent and an existing app.db migrates in place with zero row loss. It
 * does NOT alter/drop any existing column and does NOT touch PRAGMA
 * journal_mode.
 */
function migrateStreamsSortOrder(db) {
    const hasSortOrder = db
        .prepare('PRAGMA table_info(streams)')
        .all()
        .some((col) => col.name === 'sort_order');
    if (hasSortOrder) {
        return;
    }
    db.exec('ALTER TABLE streams ADD COLUMN sort_order INTEGER');
    db.exec('UPDATE streams SET sort_order = id WHERE sort_order IS NULL');
}

/**
 * Guarded in-place migration for the additive per-stream recording-quality
 * columns `codec`, `bitrate_kbps`, `bit_depth` (design §3). Mirrors the
 * `migrateStreamsSortOrder` precedent: read `PRAGMA table_info(streams)` and add
 * each column only when absent, so applySchema stays idempotent and an existing
 * app.db migrates in place with zero row loss.
 *
 * `codec` is added as `TEXT NOT NULL DEFAULT 'mp3'` — a constant default
 * `ALTER TABLE ADD COLUMN` allows, backfilling every existing row to the
 * behaviour-preserving mp3 encoding. `bitrate_kbps` is a plain nullable column
 * backfilled to 160 (the current fixed bitrate) INSIDE its own guard;
 * `bit_depth` stays NULL (not applicable to the mp3 default). Each `if` is
 * independently guarded so a half-applied migration self-heals on the next
 * boot. It does NOT alter/drop an existing column and does NOT touch PRAGMA
 * journal_mode. The authoritative value-domain rules live in
 * lib/validate-stream.js (no DB CHECK — design §3/§7), same division as
 * `streams.country`.
 */
function migrateStreamsQuality(db) {
    const cols = db.prepare('PRAGMA table_info(streams)').all();
    const has = (name) => cols.some((c) => c.name === name);
    if (!has('codec')) {
        db.exec(
            "ALTER TABLE streams ADD COLUMN codec TEXT NOT NULL DEFAULT 'mp3'"
        );
    }
    if (!has('bitrate_kbps')) {
        db.exec('ALTER TABLE streams ADD COLUMN bitrate_kbps INTEGER');
        db.exec(
            'UPDATE streams SET bitrate_kbps = 160 WHERE bitrate_kbps IS NULL'
        );
    }
    if (!has('bit_depth')) {
        db.exec('ALTER TABLE streams ADD COLUMN bit_depth INTEGER');
    }
}

/**
 * Guarded in-place migration for the additive per-hour gap-flag columns
 * `gap_seconds` + `has_silence` on the recordings table (FEAT-004). Mirrors the
 * `migrateStreamsQuality`/`migrateStreamsSortOrder` precedent: read
 * `PRAGMA table_info(recordings)` and add each column only when absent, so
 * applySchema stays idempotent and an existing app.db migrates in place with
 * zero row loss.
 *
 * `gap_seconds` is a plain nullable INTEGER (seconds of silence the recorder's
 * finalise padded into the single hour file; NULL when unknown, e.g. a legacy
 * row the recorder never finalised). `has_silence` is `INTEGER NOT NULL DEFAULT
 * 0 CHECK (has_silence IN (0,1))` — a constant default an `ALTER TABLE ADD
 * COLUMN` allows, backfilling every existing row to 0 (no known silence). Each
 * `if` is independently guarded so a half-applied migration self-heals on the
 * next boot. It does NOT alter/drop an existing column, does NOT touch the
 * recordings `status` CHECK (a gap-padded hour stays 'complete'), and does NOT
 * touch PRAGMA journal_mode.
 */
function migrateRecordingsGapFlag(db) {
    const cols = db.prepare('PRAGMA table_info(recordings)').all();
    const has = (name) => cols.some((c) => c.name === name);
    if (!has('gap_seconds')) {
        db.exec('ALTER TABLE recordings ADD COLUMN gap_seconds INTEGER');
    }
    if (!has('has_silence')) {
        db.exec(
            'ALTER TABLE recordings ADD COLUMN has_silence INTEGER NOT NULL DEFAULT 0 CHECK (has_silence IN (0,1))'
        );
    }
}

/**
 * Guarded in-place migration for the additive per-stream retention override
 * `streams.retention_hours` (nullable INTEGER, NULL = use the global
 * `log_retention`). No default, no backfill, no destructive change.
 */
function migrateStreamsRetention(db) {
    const cols = db.prepare('PRAGMA table_info(streams)').all();
    if (!cols.some((c) => c.name === 'retention_hours')) {
        db.exec('ALTER TABLE streams ADD COLUMN retention_hours INTEGER');
    }
}

/**
 * Guarded in-place migration for the video logger columns on `streams`
 * (kind, source_type, resolver_config, derived_from, video_container,
 * probe_json). Purely additive: every existing row becomes kind='audio',
 * source_type='hls'. Each column is guarded on its own so a half-applied
 * migration self-heals on the next boot.
 */
function migrateVideoColumns(db) {
    const cols = db.prepare('PRAGMA table_info(streams)').all();
    const has = (name) => cols.some((c) => c.name === name);
    if (!has('kind')) {
        db.exec(
            "ALTER TABLE streams ADD COLUMN kind TEXT NOT NULL DEFAULT 'audio' CHECK (kind IN ('audio','video'))"
        );
    }
    if (!has('source_type')) {
        db.exec(
            "ALTER TABLE streams ADD COLUMN source_type TEXT NOT NULL DEFAULT 'hls' CHECK (source_type IN ('hls','npo'))"
        );
    }
    if (!has('resolver_config')) {
        db.exec('ALTER TABLE streams ADD COLUMN resolver_config TEXT');
    }
    if (!has('derived_from')) {
        db.exec('ALTER TABLE streams ADD COLUMN derived_from INTEGER');
    }
    if (!has('video_container')) {
        db.exec('ALTER TABLE streams ADD COLUMN video_container TEXT');
    }
    if (!has('probe_json')) {
        db.exec('ALTER TABLE streams ADD COLUMN probe_json TEXT');
    }
}

/**
 * Guarded in-place migration for `streams.resolver_state` (JSON text): the
 * per-stream resolver strategy/mode/verification state and failure counter.
 * Written only by the recorder; additive, nullable, no backfill.
 */
function migrateStreamsResolverState(db) {
    const cols = db.prepare('PRAGMA table_info(streams)').all();
    if (!cols.some((c) => c.name === 'resolver_state')) {
        db.exec('ALTER TABLE streams ADD COLUMN resolver_state TEXT');
    }
}
/**
 * Guarded in-place migration for the per-hour video facts on `recordings`
 * (width, height, video_codec, av_offset_ms). All nullable, no backfill.
 */
function migrateRecordingsVideoColumns(db) {
    const cols = db.prepare('PRAGMA table_info(recordings)').all();
    const has = (name) => cols.some((c) => c.name === name);
    if (!has('width')) {
        db.exec('ALTER TABLE recordings ADD COLUMN width INTEGER');
    }
    if (!has('height')) {
        db.exec('ALTER TABLE recordings ADD COLUMN height INTEGER');
    }
    if (!has('video_codec')) {
        db.exec('ALTER TABLE recordings ADD COLUMN video_codec TEXT');
    }
    if (!has('av_offset_ms')) {
        db.exec('ALTER TABLE recordings ADD COLUMN av_offset_ms INTEGER');
    }
}

/**
 * Guarded in-place migration for `recordings.media_type` ('audio' | 'video'):
 * the per-hour media type, needed because a stream converted between audio and
 * video has hours of both kinds under one stream_folder. Adds the nullable
 * column and backfills existing rows from the file extension; idempotent (the
 * backfill only touches NULL rows).
 */
function migrateRecordingsMediaType(db) {
    const cols = db.prepare('PRAGMA table_info(recordings)').all();
    if (!cols.some((c) => c.name === 'media_type')) {
        db.exec('ALTER TABLE recordings ADD COLUMN media_type TEXT');
    }
    db.exec(
        `UPDATE recordings SET media_type = CASE
            WHEN lower(file_path) LIKE '%.mkv' OR lower(file_path) LIKE '%.mp4' OR lower(file_path) LIKE '%.ts' THEN 'video'
            ELSE 'audio' END
         WHERE media_type IS NULL`
    );
}

/**
 * Guarded table-rebuild migration: DBs created before the 'reconcile' job type
 * existed (and later 'videofinalize') carry a `type CHECK` without it on `jobs` and `schedules`, and
 * `CREATE TABLE IF NOT EXISTS` never updates it (so seedJobConfig's
 * INSERT OR IGNORE silently dropped the reconcile schedule). When the stored
 * DDL lacks the newest type ('videofinalize'), rebuild the table to the current DDL in one
 * transaction (SQLite's create-new/copy/drop/rename procedure), preserving all
 * rows, ids and the AUTOINCREMENT sequence. A second call is a no-op. Nothing
 * references these tables, so foreign_keys needs no toggling. Does NOT touch
 * PRAGMA journal_mode.
 */
const REBUILD_TABLES = [
    {
        name: 'jobs',
        ddl: JOBS_TABLE,
        columns:
            'id, type, trigger_source, status, output, created_at, started_at, finished_at',
        indexes: [JOBS_STATUS_CREATED_INDEX, JOBS_CREATED_INDEX],
    },
    {
        name: 'schedules',
        ddl: SCHEDULES_TABLE,
        columns:
            'type, enabled, frequency, minute, hour, day_of_week, last_run_at',
        indexes: [],
    },
];

function migrateJobTypeCheck(db) {
    for (const t of REBUILD_TABLES) {
        const row = db
            .prepare(
                "SELECT sql FROM sqlite_master WHERE type='table' AND name=?"
            )
            .get(t.name);
        if (!row || row.sql.includes('videofinalize')) {
            continue;
        }
        const tmp = `${t.name}_new`;
        const newDdl = t.ddl
            .replace('CREATE TABLE IF NOT EXISTS ' + t.name, `CREATE TABLE ${tmp}`);
        db.exec('BEGIN IMMEDIATE');
        try {
            const seq = db
                .prepare('SELECT seq FROM sqlite_sequence WHERE name = ?')
                .get(t.name);
            db.exec(`DROP TABLE IF EXISTS ${tmp}`);
            db.exec(newDdl);
            db.exec(
                `INSERT INTO ${tmp} (${t.columns}) SELECT ${t.columns} FROM ${t.name}`
            );
            db.exec(`DROP TABLE ${t.name}`);
            db.exec(`ALTER TABLE ${tmp} RENAME TO ${t.name}`);
            if (seq) {
                // Keep ids monotonic even if the highest old rows were deleted.
                db.prepare(
                    'UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?'
                ).run(seq.seq, t.name);
            }
            for (const idx of t.indexes) {
                db.exec(idx);
            }
            db.exec('COMMIT');
        } catch (err) {
            db.exec('ROLLBACK');
            throw err;
        }
    }
}

/*
 * Frontend-user login (separate from the admin `users`/`sessions` tables).
 * All additive; see docs/ARCHITECTURE.md "Frontend login wall".
 */
const APP_USERS_TABLE = `
CREATE TABLE IF NOT EXISTS app_users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254),
  name          TEXT,
  status        TEXT NOT NULL CHECK (status IN ('active','pending','blocked')),
  password_hash TEXT,
  source        TEXT NOT NULL CHECK (source IN ('admin','domain','self')),
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
  last_login_at TEXT
);
`;

const APP_USER_IDENTITIES_TABLE = `
CREATE TABLE IF NOT EXISTS app_user_identities (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  provider      TEXT NOT NULL CHECK (provider IN ('google','microsoft')),
  tid           TEXT NOT NULL DEFAULT '',
  subject       TEXT NOT NULL,
  email_at_link TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  last_login_at TEXT,
  UNIQUE (provider, tid, subject)
);
`;

const APP_USER_IDENTITIES_INDEX = `
CREATE INDEX IF NOT EXISTS idx_app_identities_user ON app_user_identities(user_id);
`;

const APP_USER_SESSIONS_TABLE = `
CREATE TABLE IF NOT EXISTS app_user_sessions (
  token_hash   TEXT PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  ip           TEXT,
  user_agent   TEXT
);
`;

const APP_USER_SESSIONS_INDEXES = [
    'CREATE INDEX IF NOT EXISTS idx_app_sessions_user ON app_user_sessions(user_id);',
    'CREATE INDEX IF NOT EXISTS idx_app_sessions_expires ON app_user_sessions(expires_at);',
];

const APP_OIDC_FLOWS_TABLE = `
CREATE TABLE IF NOT EXISTS app_oidc_flows (
  state_hash    TEXT PRIMARY KEY,
  provider      TEXT NOT NULL,
  nonce         TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  binder_hash   TEXT NOT NULL,
  next          TEXT NOT NULL,
  expires_at    INTEGER NOT NULL
);
`;

/**
 * Idempotent, additive creation of the frontend-user tables. Guarded by a
 * sqlite_master lookup so a boot on an already-migrated DB does nothing, and
 * no existing table is ever altered.
 */
function migrateAppUsers(db) {
    const have = (name) =>
        !!db
            .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
            .get(name);
    if (!have('app_users')) {
        db.exec(APP_USERS_TABLE);
    }
    if (!have('app_user_identities')) {
        db.exec(APP_USER_IDENTITIES_TABLE);
    }
    db.exec(APP_USER_IDENTITIES_INDEX);
    if (!have('app_user_sessions')) {
        db.exec(APP_USER_SESSIONS_TABLE);
    }
    for (const stmt of APP_USER_SESSIONS_INDEXES) {
        db.exec(stmt);
    }
    if (!have('app_oidc_flows')) {
        db.exec(APP_OIDC_FLOWS_TABLE);
    }
}

function applySchema(db) {
    db.exec(STREAMS_TABLE);
    migrateStreamsSortOrder(db);
    migrateStreamsQuality(db);
    migrateStreamsRetention(db);
    migrateVideoColumns(db);
    migrateStreamsResolverState(db);
    db.exec(USERS_TABLE);
    db.exec(JOBS_TABLE);
    db.exec(SCHEDULES_TABLE);
    migrateJobTypeCheck(db);
    db.exec(JOBS_STATUS_CREATED_INDEX);
    db.exec(JOBS_CREATED_INDEX);
    db.exec(SCHEDULES_TABLE);
    db.exec(APP_CONFIG_TABLE);
    db.exec(RECORDINGS_TABLE);
    migrateRecordingsGapFlag(db);
    migrateRecordingsVideoColumns(db);
    migrateRecordingsMediaType(db);
    db.exec(RECORDINGS_FOLDER_DATE_INDEX);
    db.exec(RECORDINGS_DATE_INDEX);
    db.exec(NOTIFICATION_INCIDENTS_TABLE);
    db.exec(NOTIFICATIONS_TABLE);
    migrateAppUsers(db);
}

module.exports = {
    applySchema,
    migrateStreamsSortOrder,
    migrateStreamsQuality,
    migrateStreamsRetention,
    migrateVideoColumns,
    migrateStreamsResolverState,
    migrateRecordingsVideoColumns,
    migrateRecordingsMediaType,
    migrateRecordingsGapFlag,
    migrateJobTypeCheck,
    migrateAppUsers,
};
