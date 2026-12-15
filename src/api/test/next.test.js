const { test } = require('node:test');
const assert = require('node:assert');
const { sanitizeNext } = require('../auth/next');

test('keeps a plain path and query', () => {
    assert.strictEqual(sanitizeNext('/'), '/');
    assert.strictEqual(sanitizeNext('/play?stream=stubru&h=3'), '/play?stream=stubru&h=3');
});
test('rejects external and scheme-relative targets', () => {
    for (const bad of [
        '//evil.com', '/\\evil.com', '\\\\evil.com', 'https://evil.com', 'http://evil.com/x',
        'javascript:alert(1)', 'evil.com', '', '/%2F%2Fevil.com', '/%5Cevil.com',
    ]) {
        assert.strictEqual(sanitizeNext(bad), '/', bad);
    }
});
test('rejects encoded CR/LF and control chars', () => {
    assert.strictEqual(sanitizeNext('/a%0d%0aSet-Cookie:x'), '/');
    assert.strictEqual(sanitizeNext('/a%0Ab'), '/');
    assert.strictEqual(sanitizeNext('/a\nb'), '/');
});
test('rejects overly long and non-string input', () => {
    assert.strictEqual(sanitizeNext('/' + 'a'.repeat(600)), '/');
    assert.strictEqual(sanitizeNext(undefined), '/');
    assert.strictEqual(sanitizeNext(['/x']), '/');
});
test('rejects login and internal prefixes', () => {
    for (const bad of [
        '/login', '/login?x=1', '/auth/app/me', '/api/settings', '/util/x', '/audio/a.mp3',
        '/internal/auth/check', '/settings', '/settings/x',
    ]) {
        assert.strictEqual(sanitizeNext(bad), '/', bad);
    }
});
test('collapses dot segments that would escape into blocked prefixes', () => {
    assert.strictEqual(sanitizeNext('/a/../api/settings'), '/');
});
