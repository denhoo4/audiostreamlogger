/**
 * Frontend-user domain logic (design §6.1): allow-list state machine, identity
 * linking, local password verification. A factory over an injected `db` so
 * tests use a temp database and nothing here opens the production file.
 *
 * States: pending, active, blocked (deleted = row removed). Every transition
 * into blocked, and every delete / password reset, revokes the user's sessions
 * in the same transaction.
 */
const crypto = require('node:crypto');
const log = require('../lib/log');
const {
    hashPassword,
    verifyPassword,
    validateUserPassword,
} = require('./password');
const { normalizeEmail, emailDomain } = require('./email');

const PENDING_CAP = 200;

class UserError extends Error {
    constructor(code, message) {
        super(message || code);
        this.name = 'UserError';
        this.code = code;
    }
}

/** Run fn inside BEGIN IMMEDIATE .. COMMIT (node:sqlite has no helper). */
function inTransaction(db, fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
        const result = fn();
        db.exec('COMMIT');
        return result;
    } catch (err) {
        try {
            db.exec('ROLLBACK');
        } catch {
            // already rolled back
        }
        throw err;
    }
}

function cleanName(raw) {
    if (typeof raw !== 'string') {
        return null;
    }
    // eslint-disable-next-line no-control-regex
    const v = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100);
    return v || null;
}

/**
 * @param {object} opts
 * @param {import('node:sqlite').DatabaseSync} opts.db
 * @param {() => string[]} [opts.getAllowedDomains]
 * @param {number} [opts.pendingCap]
 */
function createUserService({ db, getAllowedDomains = () => [], pendingCap = PENDING_CAP }) {
    // Dummy hash with the same options as real hashes, so the unknown-user path
    // costs the same as a real verification.
    let dummyHashPromise = null;
    function getDummyHash() {
        if (!dummyHashPromise) {
            dummyHashPromise = hashPassword(crypto.randomBytes(24).toString('base64url'));
        }
        return dummyHashPromise;
    }
    getDummyHash(); // warm at boot

    const byId = (id) => db.prepare('SELECT * FROM app_users WHERE id = ?').get(id);
    const byEmail = (email) => db.prepare('SELECT * FROM app_users WHERE email = ?').get(email);
    const revokeSessions = (id) =>
        db.prepare('DELETE FROM app_user_sessions WHERE user_id = ?').run(id);

    function counts() {
        const c = { active: 0, pending: 0, blocked: 0 };
        for (const r of db
            .prepare('SELECT status, COUNT(*) AS n FROM app_users GROUP BY status')
            .all()) {
            c[r.status] = r.n;
        }
        return c;
    }

    function listUsers() {
        const users = db
            .prepare(
                `SELECT * FROM app_users
                  ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, email`
            )
            .all();
        const ids = db
            .prepare(
                'SELECT id, user_id, provider, tid, created_at FROM app_user_identities ORDER BY id'
            )
            .all();
        return users.map((u) => ({
            ...u,
            identities: ids.filter((i) => i.user_id === u.id),
        }));
    }

    function getUser(id) {
        const u = byId(id);
        if (!u) {
            return null;
        }
        return {
            ...u,
            identities: db
                .prepare(
                    'SELECT id, user_id, provider, tid, created_at FROM app_user_identities WHERE user_id = ? ORDER BY id'
                )
                .all(id),
        };
    }

    async function addUser({ email, name, password }) {
        const norm = normalizeEmail(email);
        if (!norm) {
            throw new UserError('invalid_email');
        }
        let hash = null;
        if (password !== undefined && password !== null && password !== '') {
            const bad = validateUserPassword(password);
            if (bad) {
                throw new UserError(bad);
            }
            hash = await hashPassword(password);
        }
        return inTransaction(db, () => {
            if (byEmail(norm)) {
                throw new UserError('duplicate');
            }
            const r = db
                .prepare(
                    `INSERT INTO app_users (email, name, status, password_hash, source)
                     VALUES (?, ?, 'active', ?, 'admin')`
                )
                .run(norm, cleanName(name), hash);
            return getUser(Number(r.lastInsertRowid));
        });
    }

    function updateUser(id, { name, email }) {
        return inTransaction(db, () => {
            const u = byId(id);
            if (!u) {
                throw new UserError('not_found');
            }
            let newEmail = u.email;
            if (email !== undefined) {
                newEmail = normalizeEmail(email);
                if (!newEmail) {
                    throw new UserError('invalid_email');
                }
                const other = byEmail(newEmail);
                if (other && other.id !== id) {
                    throw new UserError('duplicate');
                }
            }
            const newName = name === undefined ? u.name : cleanName(name);
            db.prepare(
                "UPDATE app_users SET email = ?, name = ?, updated_at = datetime('now') WHERE id = ?"
            ).run(newEmail, newName, id);
            return getUser(id);
        });
    }

    function approve(id) {
        return inTransaction(db, () => {
            const u = byId(id);
            if (!u) {
                throw new UserError('not_found');
            }
            if (u.status !== 'active') {
                db.prepare(
                    "UPDATE app_users SET status = 'active', updated_at = datetime('now') WHERE id = ?"
                ).run(id);
            }
            return getUser(id);
        });
    }

    function block(id) {
        return inTransaction(db, () => {
            const u = byId(id);
            if (!u) {
                throw new UserError('not_found');
            }
            db.prepare(
                "UPDATE app_users SET status = 'blocked', updated_at = datetime('now') WHERE id = ?"
            ).run(id);
            revokeSessions(id);
            return getUser(id);
        });
    }

    function deleteUser(id) {
        return inTransaction(db, () => {
            if (!byId(id)) {
                throw new UserError('not_found');
            }
            revokeSessions(id);
            db.prepare('DELETE FROM app_user_identities WHERE user_id = ?').run(id);
            db.prepare('DELETE FROM app_users WHERE id = ?').run(id);
        });
    }

    async function setPassword(id, password) {
        const bad = validateUserPassword(password);
        if (bad) {
            throw new UserError(bad);
        }
        const hash = await hashPassword(password);
        return inTransaction(db, () => {
            const u = byId(id);
            if (!u) {
                throw new UserError('not_found');
            }
            db.prepare(
                "UPDATE app_users SET password_hash = ?, updated_at = datetime('now') WHERE id = ?"
            ).run(hash, id);
            revokeSessions(id);
            return u.email;
        });
    }

    function removePassword(id) {
        return inTransaction(db, () => {
            const u = byId(id);
            if (!u) {
                throw new UserError('not_found');
            }
            db.prepare(
                "UPDATE app_users SET password_hash = NULL, updated_at = datetime('now') WHERE id = ?"
            ).run(id);
            revokeSessions(id);
            return u.email;
        });
    }

    function unlinkIdentity(userId, identityId) {
        const r = db
            .prepare('DELETE FROM app_user_identities WHERE id = ? AND user_id = ?')
            .run(identityId, userId);
        if (r.changes === 0) {
            throw new UserError('not_found');
        }
    }

    /**
     * Verify email + password. Always performs one argon2 verification (against
     * a dummy hash when there is no usable account) so timing does not reveal
     * whether the account exists.
     * @returns {Promise<{result:'ok'|'invalid'|'disabled', user?: object}>}
     */
    async function verifyLocal(email, password) {
        const norm = normalizeEmail(email);
        const user = norm ? byEmail(norm) : undefined;
        const hash = user && user.password_hash ? user.password_hash : await getDummyHash();
        let ok = false;
        try {
            ok = await verifyPassword(hash, password);
        } catch {
            ok = false;
        }
        if (!user || !user.password_hash || !ok) {
            return { result: 'invalid' };
        }
        if (user.status !== 'active') {
            return { result: 'disabled', user };
        }
        return { result: 'ok', user };
    }

    function touchLogin(id) {
        db.prepare("UPDATE app_users SET last_login_at = datetime('now') WHERE id = ?").run(id);
    }

    /** Own password change: verify current, set new, keep only this session. */
    async function changeOwnPassword(userId, current, next, keepTokenHash = null) {
        const u = byId(userId);
        if (!u || !u.password_hash) {
            throw new UserError('no_password');
        }
        let ok = false;
        try {
            ok = await verifyPassword(u.password_hash, current);
        } catch {
            ok = false;
        }
        if (!ok) {
            throw new UserError('invalid_credentials');
        }
        const bad = validateUserPassword(next);
        if (bad) {
            throw new UserError(bad);
        }
        const hash = await hashPassword(next);
        inTransaction(db, () => {
            db.prepare(
                "UPDATE app_users SET password_hash = ?, updated_at = datetime('now') WHERE id = ?"
            ).run(hash, userId);
            if (keepTokenHash) {
                db.prepare(
                    'DELETE FROM app_user_sessions WHERE user_id = ? AND token_hash != ?'
                ).run(userId, keepTokenHash);
            } else {
                revokeSessions(userId);
            }
        });
    }

    /**
     * OIDC sign-in decision (design §6.1). Identity already linked is
     * authoritative; the email is only used for the first link.
     * @returns {{outcome:'active'|'pending'|'blocked'|'not_allowed', user?: object}}
     */
    function signInWithIdentity({ provider, tid = '', subject, email, name }) {
        return inTransaction(db, () => {
            const result = (user) => {
                if (user.status === 'active') {
                    touchLogin(user.id);
                    if (!user.name && cleanName(name)) {
                        db.prepare('UPDATE app_users SET name = ? WHERE id = ?').run(
                            cleanName(name),
                            user.id
                        );
                    }
                }
                return { outcome: user.status, user: byId(user.id) };
            };

            const ident = db
                .prepare(
                    'SELECT * FROM app_user_identities WHERE provider = ? AND tid = ? AND subject = ?'
                )
                .get(provider, tid, subject);
            if (ident) {
                const user = byId(ident.user_id);
                if (!user) {
                    return { outcome: 'not_allowed' };
                }
                db.prepare(
                    "UPDATE app_user_identities SET last_login_at = datetime('now') WHERE id = ?"
                ).run(ident.id);
                return result(user);
            }

            const norm = normalizeEmail(email);
            if (!norm) {
                return { outcome: 'not_allowed' };
            }
            const link = (userId) =>
                db
                    .prepare(
                        `INSERT INTO app_user_identities
                           (user_id, provider, tid, subject, email_at_link, last_login_at)
                         VALUES (?, ?, ?, ?, ?, datetime('now'))`
                    )
                    .run(userId, provider, tid, subject, norm);

            const existing = byEmail(norm);
            if (existing) {
                if (existing.status === 'blocked') {
                    return { outcome: 'blocked', user: existing };
                }
                const other = db
                    .prepare(
                        'SELECT 1 FROM app_user_identities WHERE user_id = ? AND provider = ?'
                    )
                    .get(existing.id, provider);
                if (other) {
                    log.warn(
                        `auth: refused ${provider} identity for userId=${existing.id}: different subject already linked`
                    );
                    return { outcome: 'not_allowed' };
                }
                link(existing.id);
                return result(existing);
            }

            const domainOk = getAllowedDomains().includes(emailDomain(norm));
            if (!domainOk && counts().pending >= pendingCap) {
                log.warn('auth: pending approval list is full; rejecting a new sign-in');
                return { outcome: 'not_allowed' };
            }
            const status = domainOk ? 'active' : 'pending';
            const r = db
                .prepare(
                    `INSERT INTO app_users (email, name, status, source, last_login_at)
                     VALUES (?, ?, ?, ?, ${status === 'active' ? "datetime('now')" : 'NULL'})`
                )
                .run(norm, cleanName(name), status, domainOk ? 'domain' : 'self');
            const id = Number(r.lastInsertRowid);
            link(id);
            return { outcome: status, user: byId(id) };
        });
    }

    return {
        counts,
        listUsers,
        getUser,
        addUser,
        updateUser,
        approve,
        block,
        deleteUser,
        setPassword,
        removePassword,
        unlinkIdentity,
        verifyLocal,
        touchLogin,
        changeOwnPassword,
        signInWithIdentity,
        getDummyHash,
        pendingCap,
    };
}

module.exports = { createUserService, UserError, inTransaction, PENDING_CAP };
