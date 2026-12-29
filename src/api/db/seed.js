/**
 * Idempotent admin seeding.
 *
 * seedAdmin(db) inserts a single `admin` user with an Argon2id hash of the
 * password ADMIN_PASSWORD, or 'admin' without it, the first time it runs. It never
 * inserts a second admin and never overwrites an existing hash, so restarting the
 * api is safe, and changing ADMIN_PASSWORD later has no effect.
 *
 * Whoever signs in with DEFAULT_PASSWORD can only choose a new password
 * (auth/middleware.js).
 */
const argon2 = require('argon2');

const DEFAULT_PASSWORD = 'admin';

async function seedAdmin(db, password = process.env.ADMIN_PASSWORD || DEFAULT_PASSWORD) {
    const existing = db
        .prepare('SELECT id FROM users WHERE username = ?')
        .get('admin');
    if (existing) {
        return;
    }

    const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
    db.prepare(
        'INSERT INTO users (username, password_hash) VALUES (?, ?)'
    ).run('admin', passwordHash);
}

module.exports = { seedAdmin, DEFAULT_PASSWORD };
