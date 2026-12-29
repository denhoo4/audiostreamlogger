const { test } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { needsIndex } = require('../handlers/mp4-layout');

const box = (type, payload = 0) => {
    const b = Buffer.alloc(8 + payload);
    b.writeUInt32BE(8 + payload, 0);
    b.write(type, 4, 'latin1');
    return b;
};
const box64 = (type, payload) => {
    const b = Buffer.alloc(16 + payload);
    b.writeUInt32BE(1, 0);
    b.write(type, 4, 'latin1');
    b.writeBigUInt64BE(BigInt(16 + payload), 8);
    return b;
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-mp4layout-'));
let n = 0;
const file = (...boxes) => {
    const p = path.join(dir, `f${n++}.mp4`);
    fs.writeFileSync(p, Buffer.concat(boxes));
    return p;
};

test('ftyp, moov, mdat is final', () => {
    assert.strictEqual(needsIndex(file(box('ftyp', 8), box('moov', 40), box('mdat', 100))), false);
});
test('fragmented: moov then moof needs its index', () => {
    assert.strictEqual(needsIndex(file(box('ftyp', 8), box('moov', 40), box('moof', 20), box('mdat', 100))), true);
});
test('moov after mdat (indexed in place) is final', () => {
    assert.strictEqual(needsIndex(file(box('ftyp', 8), box('mdat', 100), box('moov', 40))), false);
    assert.strictEqual(needsIndex(file(box('ftyp', 8), box64('mdat', 100), box('moov', 40))), false);
});
test('an mdat without any moov is not final', () => {
    assert.strictEqual(needsIndex(file(box('ftyp', 8), box('mdat', 100))), true);
});
test('a 64-bit box size is walked over', () => {
    assert.strictEqual(needsIndex(file(box('ftyp', 8), box64('free', 24), box('moov', 10), box('mdat', 5))), false);
    assert.strictEqual(needsIndex(file(box('ftyp', 8), box64('free', 24), box('moof', 10))), true);
});
test('size 0 (box to end of file) stops the walk', () => {
    const mdat = box('mdat', 30);
    mdat.writeUInt32BE(0, 0);
    assert.strictEqual(needsIndex(file(box('ftyp', 8), mdat)), true);
});
test('a file killed inside a fragment still reports fragmented', () => {
    const moof = box('moof', 50);
    assert.strictEqual(needsIndex(file(box('ftyp', 8), box('moov', 40), moof.subarray(0, 20))), true);
});
test('truncated, empty, garbage and missing files are false', () => {
    assert.strictEqual(needsIndex(file(Buffer.alloc(0))), false);
    assert.strictEqual(needsIndex(file(Buffer.from('x'))), false);
    assert.strictEqual(needsIndex(file(Buffer.from('not an mp4 at all'))), false);
    assert.strictEqual(needsIndex(path.join(dir, 'missing.mp4')), false);
});
test('only box headers are read, not the payload', () => {
    const reads = [];
    const spy = {
        ...fs,
        readSync: (fd, buf, off, len, pos) => {
            reads.push(len);
            return fs.readSync(fd, buf, off, len, pos);
        },
    };
    needsIndex(file(box('ftyp', 8), box('moov', 40), box('mdat', 5000)), spy);
    assert.ok(reads.every((l) => l <= 16));
});
