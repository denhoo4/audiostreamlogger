const { test } = require('node:test');
const assert = require('node:assert');
const { createTempDb } = require('./helpers/temp-db');
const { createUserService, PENDING_CAP } = require('../auth/user-service');

test('200th pending accepted, 201st not_allowed; domain users bypass the cap', () => {
    const t = createTempDb();
    try {
        let domains = [];
        const svc = createUserService({ db: t.db, getAllowedDomains: () => domains });
        assert.strictEqual(PENDING_CAP, 200);
        for (let i = 0; i < 200; i++) {
            assert.strictEqual(
                svc.signInWithIdentity({ provider: 'google', subject: `s${i}`, email: `u${i}@x.com` }).outcome,
                'pending'
            );
        }
        assert.strictEqual(svc.counts().pending, 200);
        assert.strictEqual(
            svc.signInWithIdentity({ provider: 'google', subject: 's201', email: 'u201@x.com' }).outcome,
            'not_allowed'
        );
        assert.strictEqual(svc.listUsers().length, 200);
        domains = ['ok.example'];
        assert.strictEqual(
            svc.signInWithIdentity({ provider: 'google', subject: 'd', email: 'a@ok.example' }).outcome,
            'active'
        );
    } finally {
        t.cleanup();
    }
});
