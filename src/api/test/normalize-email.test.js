const { test } = require('node:test');
const assert = require('node:assert');
const { normalizeEmail, emailDomain, normalizeDomain } = require('../auth/email');

test('normalizeEmail lowercases and trims', () => {
    assert.strictEqual(normalizeEmail('  Dennis@Example.ORG '), 'dennis@example.org');
});
test('normalizeEmail keeps plus-addressing', () => {
    assert.strictEqual(normalizeEmail('a+b@example.org'), 'a+b@example.org');
});
test('normalizeEmail NFC-normalises unicode', () => {
    assert.strictEqual(normalizeEmail('e\u0301@example.org'), '\u00e9@example.org');
});
test('normalizeEmail rejects invalid shapes', () => {
    for (const bad of [
        '', 'a', 'a@', '@b.nl', 'a@b', 'a@@b.nl', 'a b@c.nl', 'a@b..nl', 'a@-b.nl',
        'a\n@b.nl', 'a@b.nl\u0000', null, undefined, 5, {}, ('x'.repeat(65)) + '@b.nl',
        'a@' + 'x'.repeat(250) + '.nl',
    ]) {
        assert.strictEqual(normalizeEmail(bad), null, String(bad).slice(0, 20));
    }
});
test('emailDomain / normalizeDomain', () => {
    assert.strictEqual(emailDomain('a@b.example.org'), 'b.example.org');
    assert.strictEqual(normalizeDomain(' Example.ORG '), 'example.org');
    assert.strictEqual(normalizeDomain('nodot'), null);
    assert.strictEqual(normalizeDomain('a@b.nl'), null);
});
