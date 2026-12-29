/**
 * The key that signs the admin session cookies.
 *
 * SESSION_SECRET wins when it is set to a value of your own. Without it, or with one
 * of the example values that anyone can read in this repository, the api makes a
 * random key on its first start and keeps it next to the database, readable by the
 * api only. So a new install is safe without any configuration, and a restart or an
 * update does not sign anyone out.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const FILE_NAME = 'session-secret';
const PUBLIC_VALUES = ['change-me-in-production', 'dev-insecure-session-secret-change-me'];

/**
 * @param {string | undefined} configured the SESSION_SECRET of the environment
 * @param {string} dataDir directory of the database
 * @returns {{secret: string, source: 'env' | 'file' | 'created'}}
 */
function resolveSessionSecret(configured, dataDir) {
    const own = (configured || '').trim();
    if (own && !PUBLIC_VALUES.includes(own)) {
        return { secret: configured, source: 'env' };
    }
    const file = path.join(dataDir, FILE_NAME);
    if (fs.existsSync(file)) {
        const secret = fs.readFileSync(file, 'utf8').trim();
        if (secret) {
            return { secret, source: 'file' };
        }
    }
    const secret = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(file, `${secret}\n`, { mode: 0o600 });
    return { secret, source: 'created' };
}

module.exports = { resolveSessionSecret };
