const { test } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { applySchema } = require('../db/schema');

test('applySchema is idempotent and adds only the app_* tables to an old DB', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-schema-'));
    const db = new DatabaseSync(path.join(dir, 'app.db'));
    try {
        db.exec('PRAGMA foreign_keys = ON');
        // Simulate an old DB: create everything, then drop the new tables.
        applySchema(db);
        db.prepare("INSERT INTO app_config (key,value) VALUES ('keep','me')").run();
        db.prepare("INSERT INTO users (username,password_hash) VALUES ('admin','h')").run();
        for (const n of ['app_oidc_flows', 'app_user_sessions', 'app_user_identities', 'app_users']) {
            db.exec(`DROP TABLE ${n}`);
        }
        const before = db.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
        applySchema(db);
        applySchema(db);
        const after = db.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
        for (const n of ['app_users', 'app_user_identities', 'app_user_sessions', 'app_oidc_flows']) {
            assert.ok(after.includes(n), n);
        }
        for (const n of before) assert.ok(after.includes(n), n);
        assert.strictEqual(db.prepare("SELECT value FROM app_config WHERE key='keep'").get().value, 'me');
        assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM users').get().n, 1);
    } finally {
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('constraints: lowercase email, status enum, cascade delete', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-schema-'));
    const db = new DatabaseSync(path.join(dir, 'app.db'));
    try {
        db.exec('PRAGMA foreign_keys = ON');
        applySchema(db);
        assert.throws(() => db.prepare("INSERT INTO app_users (email,status,source) VALUES ('A@b.nl','active','admin')").run());
        assert.throws(() => db.prepare("INSERT INTO app_users (email,status,source) VALUES ('a@b.nl','weird','admin')").run());
        const id = Number(db.prepare("INSERT INTO app_users (email,status,source) VALUES ('a@b.nl','active','admin')").run().lastInsertRowid);
        db.prepare("INSERT INTO app_user_identities (user_id,provider,subject) VALUES (?, 'google','s')").run(id);
        assert.throws(() => db.prepare("INSERT INTO app_user_identities (user_id,provider,subject) VALUES (?, 'google','s')").run(id));
        db.prepare('DELETE FROM app_users WHERE id=?').run(id);
        assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM app_user_identities').get().n, 0);
    } finally {
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
