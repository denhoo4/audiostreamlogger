/**
 * Email / domain normalisation for the allow-list. Matching is always done on
 * the normalised value (the DB CHECK enforces lowercase).
 */
const DOMAIN_RE =
    /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/**
 * Normalise an email address: trim, NFC, lowercase. Returns null when the
 * shape is invalid. Plus-addressing is NOT stripped (a distinct mailbox).
 */
function normalizeEmail(raw) {
    if (typeof raw !== 'string') {
        return null;
    }
    const value = raw.trim().normalize('NFC').toLowerCase();
    if (value.length < 3 || value.length > 254) {
        return null;
    }
    if (/[\s\u0000-\u001f\u007f]/.test(value)) {
        return null;
    }
    const parts = value.split('@');
    if (parts.length !== 2) {
        return null;
    }
    const [local, domain] = parts;
    if (local.length < 1 || local.length > 64 || !DOMAIN_RE.test(domain)) {
        return null;
    }
    return value;
}

/** Domain of a normalised email. */
function emailDomain(email) {
    return email.slice(email.lastIndexOf('@') + 1);
}

/** Normalise a domain (trim, lowercase); null if invalid. */
function normalizeDomain(raw) {
    if (typeof raw !== 'string') {
        return null;
    }
    const value = raw.trim().toLowerCase();
    return DOMAIN_RE.test(value) ? value : null;
}

module.exports = { normalizeEmail, emailDomain, normalizeDomain, DOMAIN_RE };
