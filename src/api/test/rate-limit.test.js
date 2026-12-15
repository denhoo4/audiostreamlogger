const { test } = require('node:test');
const assert = require('node:assert');
const { createRateLimiter, MAX_KEYS } = require('../auth/rate-limit');

function setup() {
    let now = 1_000_000;
    const rl = createRateLimiter({ clock: () => now });
    return { rl, tick: (ms) => (now += ms) };
}

test('consume allows up to the limit then rejects with Retry-After', () => {
    const { rl } = setup();
    for (let i = 0; i < 3; i++) {
        assert.ok(rl.consume('start', '1.1.1.1', 3).allowed);
    }
    const r = rl.consume('start', '1.1.1.1', 3);
    assert.strictEqual(r.allowed, false);
    assert.ok(r.retryAfterSeconds >= 1);
});

test('window expiry resets the counter', () => {
    const { rl, tick } = setup();
    for (let i = 0; i < 4; i++) rl.consume('x', 'k', 3);
    tick(16 * 60 * 1000);
    assert.ok(rl.consume('x', 'k', 3).allowed);
});

test('pair lock after 5 failures does not lock the same email from another IP', () => {
    const { rl } = setup();
    for (let i = 0; i < 5; i++) rl.recordLoginFailure({ ip: '1.1.1.1', email: 'a@b.nl' });
    assert.strictEqual(rl.checkLogin({ ip: '1.1.1.1', email: 'a@b.nl' }).allowed, false);
    assert.strictEqual(rl.checkLogin({ ip: '2.2.2.2', email: 'a@b.nl' }).allowed, true);
});

test('IP limit of 20 failures blocks every email from that IP', () => {
    const { rl } = setup();
    for (let i = 0; i < 20; i++) rl.recordLoginFailure({ ip: '9.9.9.9', email: `u${i}@b.nl` });
    assert.strictEqual(rl.checkLogin({ ip: '9.9.9.9', email: 'new@b.nl' }).allowed, false);
});

test('global per-email counter only delays, never rejects', () => {
    const { rl } = setup();
    for (let i = 0; i < 30; i++) rl.recordLoginFailure({ ip: `10.0.0.${i}`, email: 'v@b.nl' });
    const c = rl.checkLogin({ ip: '10.9.9.9', email: 'v@b.nl' });
    assert.strictEqual(c.allowed, true);
    assert.strictEqual(c.delayMs, 1000);
});

test('success clears the pair; clearEmail forgets all buckets for the email', () => {
    const { rl } = setup();
    for (let i = 0; i < 5; i++) rl.recordLoginFailure({ ip: '1.1.1.1', email: 'a@b.nl' });
    rl.recordLoginSuccess({ ip: '1.1.1.1', email: 'a@b.nl' });
    assert.ok(rl.checkLogin({ ip: '1.1.1.1', email: 'a@b.nl' }).allowed);
    for (let i = 0; i < 5; i++) rl.recordLoginFailure({ ip: '1.1.1.1', email: 'a@b.nl' });
    rl.clearEmail('a@b.nl');
    assert.ok(rl.checkLogin({ ip: '1.1.1.1', email: 'a@b.nl' }).allowed);
});

test('memory stays bounded', () => {
    const { rl } = setup();
    for (let i = 0; i < MAX_KEYS + 50; i++) rl.consume('flood', `k${i}`, 5);
    assert.ok(rl.size() <= MAX_KEYS);
});
