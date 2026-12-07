/**
 * Guard: this app is SEND-ONLY towards Telegram. The same bot token is used by
 * another program that polls for its own updates, so any call that reads updates
 * or registers a webhook would steal or break its messages. Fails when such an
 * API method name appears in application source.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

// Built from parts so this file does not match its own pattern.
const FORBIDDEN = [['get', 'Updates'].join(''), ['set', 'Webhook'].join('')];
const SRC_ROOT = path.join(__dirname, '..', '..'); // .../src
// Application sources of every service (siblings are absent when only the api is mounted).
const ROOTS = ['api', 'worker', 'recorder', 'frontend/src']
    .map((r) => path.join(SRC_ROOT, r))
    .filter((r) => fs.existsSync(r));
const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', '.git']);

function walk(dir, out) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out);
        else if (/\.(js|ts|tsx|json|md)$/.test(entry.name) && entry.name !== 'package-lock.json') {
            out.push(full);
        }
    }
    return out;
}

test('source never references the Telegram polling/webhook methods', () => {
    const files = ROOTS.flatMap((r) => walk(r, []));
    assert.ok(files.length > 30, 'expected to scan the application sources');
    const hits = [];
    for (const file of files) {
        const text = fs.readFileSync(file, 'utf8').toLowerCase();
        for (const word of FORBIDDEN) {
            if (text.includes(word.toLowerCase())) hits.push(`${path.relative(SRC_ROOT, file)}: ${word}`);
        }
    }
    assert.deepStrictEqual(hits, []);
});
