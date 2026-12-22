const test = require('node:test');
const assert = require('node:assert');
const { findRemovedFolders, reapRemoved } = require('./reap-removed');

const mkLog = () => { const l = []; return { l, info: (...a) => l.push(a.join(' ')) }; };

test('findRemovedFolders: audio, video folder and tails', () => {
    const running = new Map([['a', {}], ['v', {}], ['gone', {}]]);
    const tails = new Map([['gone2', {}], ['a', {}]]);
    const streams = [{ folder: 'a' }, { folder: 'v' }];
    assert.deepStrictEqual(findRemovedFolders(running, tails, streams).sort(), ['gone', 'gone2']);
});

test('reapRemoved stops the process, blocks restart and clears the maps', () => {
    const killed = [];
    const forgotten = [];
    const log = mkLog();
    const entry = { command: { id: 1 }, intentionalStop: false };
    const tail = { command: { id: 2 }, intentionalStop: false };
    const running = new Map([['gone', entry]]);
    const tails = new Map([['gone', tail]]);
    const reaped = reapRemoved({
        running, tails, streams: [], killStale: (c) => killed.push(c.id), log,
        forgetVideo: (f) => forgotten.push(f),
    });
    assert.deepStrictEqual(reaped, ['gone']);
    assert.ok(entry.intentionalStop && tail.intentionalStop);
    assert.strictEqual(running.size + tails.size, 0);
    assert.deepStrictEqual(killed.sort(), [1, 2]);
    assert.deepStrictEqual(forgotten, ['gone']);
    assert.strictEqual(log.l.length, 1);
});

test('reapRemoved handles an entry that is still probing (no command)', () => {
    const killed = [];
    const entry = { command: null, intentionalStop: false };
    const running = new Map([['gone', entry]]);
    reapRemoved({ running, tails: new Map(), streams: [], killStale: (c) => killed.push(c), log: mkLog() });
    assert.ok(entry.intentionalStop);
    assert.strictEqual(running.size, 0);
    assert.deepStrictEqual(killed, []);
});

test('reapRemoved does nothing when the stream is still present', () => {
    const entry = { command: { id: 1 }, intentionalStop: false };
    const running = new Map([['a', entry]]);
    const reaped = reapRemoved({ running, tails: new Map(), streams: [{ folder: 'a' }], killStale: () => assert.fail('no kill'), log: mkLog() });
    assert.deepStrictEqual(reaped, []);
    assert.strictEqual(running.size, 1);
    assert.strictEqual(entry.intentionalStop, false);
});
