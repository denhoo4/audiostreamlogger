const test = require('node:test');
const assert = require('node:assert');
const { createAttemptTracker, redact } = require('./start-attempt');
const { createStartBackoff } = require('./backoff-helpers');
const state = require('./resolvers/state');

const log = { info() {}, warn() {}, error() {} };
const ITEM = { name: 'X', folder: 'x', kind: 'audio', url: 'https://page.example/live' };
function setup(over = {}) {
    let t = 1_000_000;
    const saved = [];
    const sleeps = [];
    const calls = [];
    const tracker = createAttemptTracker({
        resolveStreamUrl: async (it) => { calls.push(it); return { url: 'https://cdn.example/s.m3u8?token=SECRET', state: { v: 1, src: state.srcKey(it.url, it.kind), strategy: 'scan', mode: 'dynamic', failures: (it.resolver_state && it.resolver_state.failures) || 0 } }; },
        saveState: (folder, s) => saved.push([folder, s]),
        log,
        sleep: async (ms) => { sleeps.push(ms); },
        now: () => t,
        ...over,
    });
    return { tracker, saved, sleeps, calls, advance: (ms) => { t += ms; } };
}

test('createStartBackoff: 1, 2, 5, 10, 10 minutes and a healthy run resets', () => {
    let t = 0;
    const b = createStartBackoff({ now: () => t });
    const delays = [];
    for (let i = 0; i < 5; i++) delays.push(b.noteFailure('f', null).delayMs / 60000);
    assert.deepStrictEqual(delays, [1, 2, 5, 10, 10]);
    assert.strictEqual(b.blocked('f'), true);
    t += 10 * 60000 + 1;
    assert.strictEqual(b.blocked('f'), false);
    assert.strictEqual(b.noteFailure('f', 61000).failures, 0);
    assert.strictEqual(b.blocked('f'), false);
    b.noteFailure('f', null);
    b.forget('f');
    assert.strictEqual(b.map.has('f'), false);
});
test('resolve returns the URL and persists the new state once', async () => {
    const t = setup();
    assert.strictEqual(await t.tracker.resolve(ITEM), 'https://cdn.example/s.m3u8?token=SECRET');
    assert.strictEqual(t.saved.length, 1);
    await t.tracker.resolve(ITEM);
    assert.strictEqual(t.saved.length, 1);
    assert.ok(!JSON.stringify(t.saved).includes('SECRET'));
});
test('dynamic mode: the resolver runs at every attempt and on every retry', async () => {
    let n = 0;
    const t = setup({ resolveStreamUrl: async () => { n += 1; if (n < 3) throw Object.assign(new Error('page: request failed'), { name: 'ResolveError' }); return { url: `https://cdn.example/s.m3u8?token=T${n}` }; } });
    assert.strictEqual(await t.tracker.resolve(ITEM), 'https://cdn.example/s.m3u8?token=T3');
    assert.deepStrictEqual(t.sleeps, [10000, 10000]);
    assert.strictEqual(await t.tracker.resolve(ITEM), 'https://cdn.example/s.m3u8?token=T4');
});
test('three failed tries: null, error text kept without URLs, failure recorded with backoff and state', async () => {
    const t = setup({ resolveStreamUrl: async () => { throw Object.assign(new Error('no stream found on page'), { name: 'ResolveError' }); } });
    assert.strictEqual(await t.tracker.resolve(ITEM), null);
    const r = t.tracker.failed(ITEM, null);
    assert.deepStrictEqual([r.failures, r.delayMs], [1, 60000]);
    assert.strictEqual(t.tracker.blocked('x'), true);
    const last = t.saved.at(-1)[1];
    assert.deepStrictEqual([last.failures, last.lastError], [1, 'no stream found on page']);
    // a non-ResolveError never leaks its message
    const t2 = setup({ resolveStreamUrl: async () => { throw new Error('connect ECONNREFUSED https://cdn.example/s.m3u8?token=SECRET'); } });
    await t2.tracker.resolve(ITEM);
    t2.tracker.failed(ITEM, null);
    assert.strictEqual(t2.saved.at(-1)[1].lastError, 'request failed');
});
test('failure counter reaches 3 after three failed attempts, drops the cached URL, and resets after a healthy run', async () => {
    const t = setup();
    const cached = { ...ITEM, resolver_state: { v: 1, src: state.srcKey(ITEM.url, 'audio'), mode: 'tokenless', tokenlessUrl: 'https://cdn.example/s.m3u8', failures: 0 } };
    for (let i = 1; i <= 3; i++) {
        const r = t.tracker.failed(cached, 5000, 'recording ended with an error');
        assert.strictEqual(r.failures, i);
    }
    const s = t.saved.at(-1)[1];
    assert.deepStrictEqual([s.failures, s.tokenlessUrl], [3, undefined]);
    t.tracker.clean(cached, 120000);
    assert.strictEqual(t.saved.at(-1)[1].failures, 0);
    assert.strictEqual(t.saved.at(-1)[1].lastError, undefined);
    assert.strictEqual(t.tracker.blocked('x'), false);
});
test('a short clean run clears the backoff but keeps the persisted counter', async () => {
    const t = setup();
    t.tracker.failed(ITEM, null);
    const n = t.saved.length;
    t.tracker.clean(ITEM, 5000);
    assert.strictEqual(t.tracker.blocked('x'), false);
    assert.strictEqual(t.saved.length, n);
});
test('persisted count continues after a recorder restart (seed)', () => {
    const t = setup();
    const item = { ...ITEM, resolver_state: { v: 1, src: state.srcKey(ITEM.url, 'audio'), failures: 2 } };
    assert.strictEqual(t.tracker.failed(item, null).failures, 3);
});
test('state of an edited URL does not carry its old failures', () => {
    const t = setup();
    const item = { ...ITEM, resolver_state: { v: 1, src: state.srcKey('https://old.example/', 'audio'), failures: 5 } };
    assert.strictEqual(t.tracker.failed(item, null).failures, 1);
});
test('switching kind clears the backoff of the folder', () => {
    const t = setup();
    t.tracker.noteKind(ITEM);
    t.tracker.failed(ITEM, null);
    assert.strictEqual(t.tracker.blocked('x'), true);
    t.tracker.noteKind({ ...ITEM, kind: 'video' });
    assert.strictEqual(t.tracker.blocked('x'), false);
});
test('inactive attempts stop resolving; redact hides URLs', async () => {
    const t = setup();
    assert.strictEqual(await t.tracker.resolve(ITEM, () => false), null);
    assert.strictEqual(t.calls.length, 0);
    assert.strictEqual(redact('boom https://a.example/x?t=1 end'), 'boom <url> end');
});
