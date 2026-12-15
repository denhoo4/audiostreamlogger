const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { createTempDb } = require('./helpers/temp-db');
const { createUserService, UserError } = require('../auth/user-service');
const { createUserSessions } = require('../auth/user-sessions');

let t, svc, sessions, domains;
beforeEach(() => {
    t = createTempDb();
    domains = [];
    svc = createUserService({ db: t.db, getAllowedDomains: () => domains });
    sessions = createUserSessions({ db: t.db });
});
afterEach(() => t.cleanup());

const G = (sub, email, extra = {}) => ({ provider: 'google', tid: '', subject: sub, email, name: 'N', ...extra });

test('admin add: active, normalised, duplicate -> error, optional password', async () => {
    const u = await svc.addUser({ email: 'A@B.nl', name: 'Ann', password: 'longenough1' });
    assert.strictEqual(u.email, 'a@b.nl');
    assert.strictEqual(u.status, 'active');
    assert.strictEqual(u.source, 'admin');
    assert.ok(u.password_hash.startsWith('$argon2id$'));
    await assert.rejects(svc.addUser({ email: 'a@B.NL' }), (e) => e.code === 'duplicate');
    await assert.rejects(svc.addUser({ email: 'bad' }), (e) => e.code === 'invalid_email');
    await assert.rejects(svc.addUser({ email: 'c@b.nl', password: 'short' }), (e) => e.code === 'password_too_short');
    const noPw = await svc.addUser({ email: 'd@b.nl' });
    assert.strictEqual(noPw.password_hash, null);
});

test('unknown email -> pending; approve -> active; block -> blocked; unblock via approve', () => {
    const r = svc.signInWithIdentity(G('s1', 'New@x.com'));
    assert.strictEqual(r.outcome, 'pending');
    assert.strictEqual(r.user.source, 'self');
    assert.strictEqual(svc.signInWithIdentity(G('s1', 'ignored@x.com')).outcome, 'pending');
    assert.strictEqual(svc.approve(r.user.id).status, 'active');
    assert.strictEqual(svc.signInWithIdentity(G('s1', 'x@x.com')).outcome, 'active');
    assert.strictEqual(svc.block(r.user.id).status, 'blocked');
    assert.strictEqual(svc.signInWithIdentity(G('s1', 'x@x.com')).outcome, 'blocked');
    assert.strictEqual(svc.approve(r.user.id).status, 'active');
});

test('block and delete revoke sessions in the same step', async () => {
    const u = await svc.addUser({ email: 'a@b.nl' });
    const { token } = sessions.createSession(u.id);
    assert.ok(sessions.lookup(token));
    svc.block(u.id);
    assert.strictEqual(sessions.lookup(token), null);
    svc.approve(u.id);
    const s2 = sessions.createSession(u.id).token;
    svc.deleteUser(u.id);
    assert.strictEqual(sessions.lookup(s2), null);
    assert.strictEqual(svc.getUser(u.id), null);
    assert.throws(() => svc.deleteUser(u.id), (e) => e.code === 'not_found');
});

test('allowed domain: unknown verified email becomes active (source domain)', () => {
    domains = ['corp.example'];
    const r = svc.signInWithIdentity(G('d1', 'Emp@Corp.Example'));
    assert.strictEqual(r.outcome, 'active');
    assert.strictEqual(r.user.source, 'domain');
    assert.ok(r.user.last_login_at);
});

test('pre-added email links identity at first login and stays authoritative', async () => {
    const u = await svc.addUser({ email: 'pre@b.nl' });
    const r = svc.signInWithIdentity(G('sub-1', 'PRE@b.nl'));
    assert.strictEqual(r.outcome, 'active');
    assert.strictEqual(svc.getUser(u.id).identities.length, 1);
    // Later token carries another email: identity wins, no new user.
    const again = svc.signInWithIdentity(G('sub-1', 'other@b.nl'));
    assert.strictEqual(again.user.id, u.id);
    assert.strictEqual(svc.listUsers().length, 1);
});

test('same provider with a different subject is refused', async () => {
    await svc.addUser({ email: 'pre@b.nl' });
    assert.strictEqual(svc.signInWithIdentity(G('sub-1', 'pre@b.nl')).outcome, 'active');
    assert.strictEqual(svc.signInWithIdentity(G('sub-2', 'pre@b.nl')).outcome, 'not_allowed');
    // A different provider may link to the same user.
    const ms = svc.signInWithIdentity({ provider: 'microsoft', tid: 'tid', subject: 'm1', email: 'pre@b.nl' });
    assert.strictEqual(ms.outcome, 'active');
});

test('blocked users never link an identity', async () => {
    const u = await svc.addUser({ email: 'bl@b.nl' });
    svc.block(u.id);
    assert.strictEqual(svc.signInWithIdentity(G('x', 'bl@b.nl')).outcome, 'blocked');
    assert.strictEqual(svc.getUser(u.id).identities.length, 0);
});

test('invalid email claim is not_allowed; pending existing user stays pending', async () => {
    assert.strictEqual(svc.signInWithIdentity(G('x', 'nope')).outcome, 'not_allowed');
    const r = svc.signInWithIdentity(G('p', 'p@x.com'));
    assert.strictEqual(svc.signInWithIdentity({ provider: 'microsoft', tid: 't', subject: 'q', email: 'p@x.com' }).outcome, 'pending');
    assert.strictEqual(r.outcome, 'pending');
});

test('updateUser changes name/email, keeps identities; duplicates conflict', async () => {
    const a = await svc.addUser({ email: 'a@b.nl' });
    await svc.addUser({ email: 'c@b.nl' });
    svc.signInWithIdentity(G('s', 'a@b.nl'));
    const upd = svc.updateUser(a.id, { name: ' New ', email: 'A2@b.nl' });
    assert.strictEqual(upd.email, 'a2@b.nl');
    assert.strictEqual(upd.name, 'New');
    assert.strictEqual(upd.identities.length, 1);
    assert.throws(() => svc.updateUser(a.id, { email: 'c@b.nl' }), (e) => e.code === 'duplicate');
    assert.throws(() => svc.updateUser(999, {}), (e) => e.code === 'not_found');
});

test('password set/remove revokes sessions; unlink identity', async () => {
    const a = await svc.addUser({ email: 'a@b.nl' });
    svc.signInWithIdentity(G('s', 'a@b.nl'));
    const tok = sessions.createSession(a.id).token;
    await svc.setPassword(a.id, 'brand-new-pass');
    assert.strictEqual(sessions.lookup(tok), null);
    assert.strictEqual((await svc.verifyLocal('A@b.nl', 'brand-new-pass')).result, 'ok');
    const tok2 = sessions.createSession(a.id).token;
    svc.removePassword(a.id);
    assert.strictEqual(sessions.lookup(tok2), null);
    assert.strictEqual((await svc.verifyLocal('a@b.nl', 'brand-new-pass')).result, 'invalid');
    const idn = svc.getUser(a.id).identities[0];
    svc.unlinkIdentity(a.id, idn.id);
    assert.strictEqual(svc.getUser(a.id).identities.length, 0);
    assert.throws(() => svc.unlinkIdentity(a.id, idn.id), (e) => e.code === 'not_found');
});

test('verifyLocal: ok / invalid / disabled', async () => {
    const a = await svc.addUser({ email: 'a@b.nl', password: 'correct-horse' });
    assert.strictEqual((await svc.verifyLocal('a@b.nl', 'correct-horse')).result, 'ok');
    assert.strictEqual((await svc.verifyLocal('a@b.nl', 'wrong-horse!!')).result, 'invalid');
    assert.strictEqual((await svc.verifyLocal('nobody@b.nl', 'correct-horse')).result, 'invalid');
    svc.block(a.id);
    assert.strictEqual((await svc.verifyLocal('a@b.nl', 'correct-horse')).result, 'disabled');
    assert.strictEqual((await svc.verifyLocal('a@b.nl', 'wrong-horse!!')).result, 'invalid');
});

test('changeOwnPassword verifies current and keeps only the current session', async () => {
    const a = await svc.addUser({ email: 'a@b.nl', password: 'correct-horse' });
    const keep = sessions.createSession(a.id);
    const other = sessions.createSession(a.id);
    const keepHash = sessions.lookup(keep.token).tokenHash;
    await assert.rejects(svc.changeOwnPassword(a.id, 'nope-nope', 'another-pass1', keepHash), (e) => e.code === 'invalid_credentials');
    await assert.rejects(svc.changeOwnPassword(a.id, 'correct-horse', 'short', keepHash), (e) => e.code === 'password_too_short');
    await svc.changeOwnPassword(a.id, 'correct-horse', 'another-pass1', keepHash);
    assert.ok(sessions.lookup(keep.token));
    assert.strictEqual(sessions.lookup(other.token), null);
    assert.strictEqual((await svc.verifyLocal('a@b.nl', 'another-pass1')).result, 'ok');
});

test('list orders pending first and never needs identities join errors', async () => {
    await svc.addUser({ email: 'z@b.nl' });
    svc.signInWithIdentity(G('p', 'pend@x.com'));
    const list = svc.listUsers();
    assert.strictEqual(list[0].status, 'pending');
    assert.deepStrictEqual(svc.counts(), { active: 1, pending: 1, blocked: 0 });
    assert.ok(UserError);
});
