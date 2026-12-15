/**
 * Password hashing shared by the admin auth service and the frontend-user
 * services. Deliberately has NO db import: requiring this module must never
 * open /usr/src/app/data/app.db.
 *
 * Argon2id with the library defaults (the options object is exported so the
 * constant-time dummy hash for unknown users uses the identical parameters).
 */
const argon2 = require('argon2');

const ARGON2_OPTIONS = Object.freeze({ type: argon2.argon2id });

const MIN_USER_PASSWORD_LENGTH = 8;
const MAX_USER_PASSWORD_LENGTH = 128;

/** Hash a plaintext password with Argon2id. */
function hashPassword(password) {
    return argon2.hash(password, { ...ARGON2_OPTIONS });
}

/** Verify a plaintext password against a stored Argon2id hash. */
function verifyPassword(hash, password) {
    return argon2.verify(hash, password);
}

/**
 * Policy for frontend-user passwords (admin-set and self-service).
 * Returns null when valid, else a short error code.
 */
function validateUserPassword(password) {
    if (typeof password !== 'string') {
        return 'password_invalid';
    }
    if (password.length < MIN_USER_PASSWORD_LENGTH) {
        return 'password_too_short';
    }
    if (password.length > MAX_USER_PASSWORD_LENGTH) {
        return 'password_too_long';
    }
    return null;
}

module.exports = {
    ARGON2_OPTIONS,
    MIN_USER_PASSWORD_LENGTH,
    MAX_USER_PASSWORD_LENGTH,
    hashPassword,
    verifyPassword,
    validateUserPassword,
};
