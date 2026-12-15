/** Temp-file DatabaseSync with the full schema, for tests of the auth modules. */
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { applySchema } = require('../../db/schema');

function createTempDb(prefix = 'asl-auth-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const file = path.join(dir, 'app.db');
    const db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode = DELETE');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA foreign_keys = ON');
    applySchema(db);
    return {
        db,
        file,
        dir,
        cleanup() {
            try {
                db.close();
            } catch {
                // ignore
            }
            fs.rmSync(dir, { recursive: true, force: true });
        },
    };
}

/** Make `require('../db')` return `db` (for tests of existing routers). */
function stubDbModule(db) {
    const dbModulePath = require.resolve('../../db');
    require.cache[dbModulePath] = {
        id: dbModulePath,
        filename: dbModulePath,
        loaded: true,
        exports: db,
    };
}

module.exports = { createTempDb, stubDbModule };
