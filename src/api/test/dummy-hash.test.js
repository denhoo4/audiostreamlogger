const { test } = require('node:test');
const assert = require('node:assert');
const argon2 = require('argon2');
const { hashPassword, ARGON2_OPTIONS } = require('../auth/password');
const { createUserService } = require('../auth/user-service');

// No db stub needed: password.js and user-service.js never import ../db.
const paramSegment = (h) => h.split('$').slice(1, 4).join('$');

test('dummy and real hashes share the argon2id parameter segment', async () => {
    const real = await hashPassword('some real password');
    const stub = { prepare() { throw new Error('unused'); }, exec() {} };
    const svc = createUserService({ db: stub });
    const dummy = await svc.getDummyHash();
    assert.match(dummy, /^\$argon2id\$v=\d+\$m=\d+,t=\d+,p=\d+\$/);
    assert.strictEqual(paramSegment(dummy), paramSegment(real));
    assert.strictEqual(ARGON2_OPTIONS.type, argon2.argon2id);
});

test('unknown-email and wrong-password paths both call argon2.verify', async () => {
    const db = {
        prepare: () => ({ get: (email) => (email === 'a@b.nl' ? { id: 1, email, password_hash: realHash, status: 'active' } : undefined) }),
        exec() {},
    };
    const realHash = await hashPassword('right-password');
    const svc = createUserService({ db });
    const orig = argon2.verify;
    let calls = 0;
    argon2.verify = (...a) => { calls++; return orig(...a); };
    try {
        assert.strictEqual((await svc.verifyLocal('nobody@b.nl', 'x'.repeat(10))).result, 'invalid');
        assert.strictEqual((await svc.verifyLocal('a@b.nl', 'wrong-password')).result, 'invalid');
        assert.strictEqual(calls, 2);
    } finally {
        argon2.verify = orig;
    }
});

test('password.js does not open the production database', () => {
    const src = require('node:fs').readFileSync(require.resolve('../auth/password'), 'utf8');
    assert.ok(!/require\(['"]\.\.\/db/.test(src));
    const us = require('node:fs').readFileSync(require.resolve('../auth/user-service'), 'utf8');
    assert.ok(!/require\(['"]\.\.\/db/.test(us));
});
