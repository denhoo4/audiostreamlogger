/**
 * /api/backup routes: authenticated DB backup/export + import (FEAT-003).
 *
 *   - GET  /api/backup/export (requireAuth) -> a JSON attachment with streams +
 *     an allowlist of safe app_config keys (buildBackup).
 *   - GET  /api/backup/db     (requireAuth) -> a scrubbed copy of the SQLite
 *     file (no secrets, no frontend-user hashes/sessions) as an octet-stream
 *     attachment, 404 when missing.
 *   - POST /api/backup/import (requireAuth) -> validate + upsert streams by
 *     folder and apply ONLY allowlisted app_config keys, reporting
 *     imported/updated/skipped. Never touches users/sessions/jobs/schedules.
 *
 * The import body may exceed the global 100kb express.json limit, so this route
 * mounts a ROUTE-LOCAL express.json({ limit: '5mb' }) ahead of its handler.
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { DatabaseSync } = require('node:sqlite');
const express = require('express');
const router = express.Router();
const { requireAuth } = require('../auth/middleware');
const { SECRET_KEYS } = require('../notify/config');
const {
    buildBackup,
    pickSafeConfig,
    validateBackup,
} = require('../lib/backup');
const {
    getConfig,
    setConfig,
    ConfigValidationError,
} = require('../services/app-config');
const {
    listStreams,
    getStreamByFolder,
    createStream,
    updateStream,
    DuplicateFolderError,
} = require('../services/streams');

// The SQLite file lives on the ./data bind mount at a fixed container path (see
// db/index.js, which keeps DB_PATH private). Hardcoded here the same way
// routes/branding.js hardcodes the branding dir.
const DB_PATH = path.join('/usr/src/app/data', 'app.db');
// Injectable for tests via router.configure(); the db handle is resolved lazily
// so existing tests that stub ../db keep working.
const deps = { dbPath: DB_PATH, getDb: () => require('../db'), tmpDir: os.tmpdir() };
router.configure = ({ dbPath, db, tmpDir } = {}) => {
    if (dbPath) deps.dbPath = dbPath;
    if (db) deps.getDb = () => db;
    if (tmpDir) deps.tmpDir = tmpDir;
};

/** YYYY-MM-DD in UTC for the export filename. */
function dateStamp() {
    return new Date().toISOString().slice(0, 10);
}

// GET /api/backup/export (requireAuth) — downloadable JSON backup.
router.get('/export', requireAuth, (req, res) => {
    try {
        const streams = listStreams();
        const config = {
            app_title: getConfig('app_title'),
            log_retention: getConfig('log_retention'),
            recorder_minute: getConfig('recorder_minute'),
            output_retention_count: getConfig('output_retention_count'),
        };
        const backup = buildBackup({ streams, config });

        res.set('Content-Type', 'application/json');
        res.set(
            'Content-Disposition',
            `attachment; filename="audiostreamlogger-backup-${dateStamp()}.json"`
        );
        return res.send(JSON.stringify(backup, null, 2));
    } catch (err) {
        console.error('Error building backup:', err);
        return res
            .status(500)
            .json({ error: `Internal Server Error: ${err.message}` });
    }
});

/**
 * Build a scrubbed copy of the database in a private temp dir and return its
 * path. The copy is made with VACUUM INTO on the live handle, then every secret
 * is removed: secure_delete is switched ON first so deleted/updated content is
 * zeroed instead of lingering in free pages, and a final VACUUM rebuilds the
 * file so no free pages remain. The admin `users` hashes are deliberately KEPT
 * (a restore needs them to log in; they are already in today's download);
 * frontend-user hashes, sessions, OIDC flows, provider secrets and the
 * secrets of the notification channels are removed.
 */
function buildScrubbedCopy(db) {
    const dir = fs.mkdtempSync(path.join(deps.tmpDir, 'bk-'));
    fs.chmodSync(dir, 0o700);
    const file = path.join(dir, 'app.db');
    try {
        db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
        const copy = new DatabaseSync(file);
        try {
            copy.exec('PRAGMA secure_delete = ON');
            const has = (name) =>
                !!copy
                    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
                    .get(name);
            for (const table of ['app_user_sessions', 'app_oidc_flows', 'sessions']) {
                if (has(table)) {
                    copy.exec(`DELETE FROM ${table}`);
                }
            }
            if (has('app_users')) {
                copy.exec('UPDATE app_users SET password_hash = NULL');
            }
            copy.exec(
                "DELETE FROM app_config WHERE key LIKE 'auth\\_%' ESCAPE '\\'"
            );
            const drop = copy.prepare('DELETE FROM app_config WHERE key = ?');
            for (const key of SECRET_KEYS) {
                drop.run(key);
            }
            copy.exec('VACUUM');
        } finally {
            copy.close();
        }
        return { dir, file };
    } catch (err) {
        fs.rmSync(dir, { recursive: true, force: true });
        throw err;
    }
}

// GET /api/backup/db (requireAuth) — stream a SCRUBBED copy of the SQLite file.
router.get('/db', requireAuth, (req, res) => {
    if (!fs.existsSync(deps.dbPath)) {
        return res.status(404).json({ error: 'database file not found' });
    }
    let copy;
    try {
        copy = buildScrubbedCopy(deps.getDb());
    } catch (err) {
        console.error('Error building scrubbed backup:', err.message);
        return res.status(500).json({ error: 'Internal Server Error' });
    }
    const cleanup = () => fs.rmSync(copy.dir, { recursive: true, force: true });
    res.set('Content-Type', 'application/octet-stream');
    res.set('Content-Disposition', 'attachment; filename="app.db"');
    const stream = fs.createReadStream(copy.file);
    stream.on('error', (err) => {
        console.error('Error streaming app.db:', err.message);
        cleanup();
        if (!res.headersSent) {
            res.status(500).json({ error: 'Internal Server Error' });
        } else {
            res.destroy(err);
        }
    });
    res.on('close', cleanup);
    return stream.pipe(res);
});

// POST /api/backup/import (requireAuth) — upsert streams + apply safe config.
router.post('/import', requireAuth, express.json({ limit: '5mb' }), (req, res) => {
    const body = req.body || {};
    const { ok, errors, streams } = validateBackup(body);
    if (!ok) {
        return res.status(400).json({ error: errors.join('; ') });
    }

    let imported = 0;
    let updated = 0;
    const skipped = [];

    for (const entry of streams) {
        const stream = entry.stream || {};
        if (!entry.valid) {
            skipped.push({ folder: stream.folder ?? null, reason: entry.error });
            continue;
        }

        const fields = {
            country: stream.country,
            name: stream.name,
            folder: stream.folder,
            url: stream.url,
            codec: stream.codec,
            bitrate_kbps: stream.bitrate_kbps,
            bit_depth: stream.bit_depth,
            retention_hours: stream.retention_hours,
            kind: stream.kind,
            source_type: stream.source_type,
            resolver_config: stream.resolver_config,
        };

        try {
            const existing = getStreamByFolder(stream.folder);
            if (existing && (existing.derived_from != null || existing.kind !== (stream.kind || 'audio'))) {
                skipped.push({ folder: stream.folder, reason: 'folder in use by a stream of another kind' });
                continue;
            }
            if (existing) {
                updateStream(existing.id, fields);
                updated += 1;
            } else {
                createStream(fields);
                imported += 1;
            }
        } catch (err) {
            // DuplicateFolderError defensively (a concurrent create), or any
            // other write failure: skip-and-report rather than abort the import.
            const reason =
                err instanceof DuplicateFolderError
                    ? 'folder already in use'
                    : err.message;
            skipped.push({ folder: stream.folder ?? null, reason });
        }
    }

    const config_applied = [];
    const config_skipped = [];
    const safeConfig = pickSafeConfig(body.app_config);
    for (const [key, value] of Object.entries(safeConfig)) {
        try {
            setConfig(key, value);
            config_applied.push(key);
        } catch (err) {
            if (err instanceof ConfigValidationError) {
                config_skipped.push({ key, reason: err.error });
            } else {
                config_skipped.push({ key, reason: err.message });
            }
        }
    }

    return res.json({
        imported,
        updated,
        skipped,
        config_applied,
        config_skipped,
    });
});

router.createBackupRouter = () => router;
module.exports = router;
