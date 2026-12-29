const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveSessionSecret } = require('../auth/session-secret');

test('without a secret of your own a random one is made once and kept', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-secret-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const first = resolveSessionSecret('', dir);
    assert.strictEqual(first.source, 'created');
    assert.match(first.secret, /^[0-9a-f]{64}$/);
    assert.strictEqual(fs.statSync(path.join(dir, 'session-secret')).mode & 0o777, 0o600);

    // Unset, blank and the example values of this repository all mean "none".
    for (const v of [undefined, '  ', 'change-me-in-production', 'dev-insecure-session-secret-change-me']) {
        assert.deepStrictEqual(resolveSessionSecret(v, dir), { secret: first.secret, source: 'file' });
    }
});

test('SESSION_SECRET wins and writes nothing', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-secret-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    assert.deepStrictEqual(resolveSessionSecret('my-own', dir), { secret: 'my-own', source: 'env' });
    assert.deepStrictEqual(fs.readdirSync(dir), []);
});
