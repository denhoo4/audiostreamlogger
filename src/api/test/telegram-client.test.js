const { test } = require('node:test');
const assert = require('node:assert');
const { sendTelegram, redact } = require('../notify/telegram');

const TOKEN = '123456789:AAFakeTokenForTestsOnly_0123456789abc';

function fakeClient(response) {
    const calls = [];
    return {
        calls,
        async post(url, body) {
            calls.push({ url, body });
            if (response instanceof Error) throw response;
            return response;
        },
    };
}

test('sendTelegram only ever calls https sendMessage', async () => {
    const client = fakeClient({ ok: true, status: 200, body: { ok: true } });
    const res = await sendTelegram({ token: TOKEN, chatId: '42', text: 'hoi', httpClient: client });
    assert.deepStrictEqual(res, { ok: true });
    assert.strictEqual(client.calls.length, 1);
    assert.strictEqual(client.calls[0].url, `https://api.telegram.org/bot${TOKEN}/sendMessage`);
    assert.deepStrictEqual(client.calls[0].body, { chat_id: '42', text: 'hoi' });
});

test('HTTP errors are reported without the token', async () => {
    const client = fakeClient({ ok: false, status: 401, body: { description: 'Unauthorized' } });
    const res = await sendTelegram({ token: TOKEN, chatId: '42', text: 'x', httpClient: client });
    assert.strictEqual(res.ok, false);
    assert.match(res.error, /Unauthorized/);
    assert.ok(!res.error.includes(TOKEN));
});

test('thrown network errors containing the URL are redacted', async () => {
    const client = fakeClient(new Error(`fetch failed for https://api.telegram.org/bot${TOKEN}/sendMessage`));
    const res = await sendTelegram({ token: TOKEN, chatId: '42', text: 'x', httpClient: client });
    assert.strictEqual(res.ok, false);
    assert.ok(!res.error.includes(TOKEN));
    assert.ok(!res.error.includes('AAFake'));
});

test('missing token or chat id never reaches the client', async () => {
    const client = fakeClient({ ok: true, status: 200 });
    assert.strictEqual((await sendTelegram({ token: '', chatId: '1', text: 'x', httpClient: client })).ok, false);
    assert.strictEqual((await sendTelegram({ token: TOKEN, chatId: '', text: 'x', httpClient: client })).ok, false);
    assert.strictEqual(client.calls.length, 0);
});

test('redact strips bare tokens and /bot<token>/ paths', () => {
    assert.strictEqual(redact(`a ${TOKEN} b`, TOKEN), 'a [token] b');
    assert.strictEqual(redact('GET /bot999:zzz/sendMessage', ''), 'GET /bot[token]/sendMessage');
});
