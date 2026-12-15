const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { createTempDb } = require('./helpers/temp-db');
const { createAuthConfig, AuthConfigError } = require('../services/auth-config');

let t, cfg;
beforeEach(() => {
    t = createTempDb();
    cfg = createAuthConfig({ db: t.db, env: {} });
});
afterEach(() => t.cleanup());

const bad = (patch, field) =>
    assert.throws(() => cfg.update(patch), (e) => e instanceof AuthConfigError && (field ? e.field === field : true), JSON.stringify(patch));

test('defaults: switch off, 30 days, no providers', () => {
    const v = cfg.getSettingsView();
    assert.strictEqual(v.requireLogin, false);
    assert.strictEqual(v.sessionDays, 30);
    assert.strictEqual(v.google.secretConfigured, false);
    assert.strictEqual(v.google.redirectUri, null);
    assert.strictEqual(v.discoveryOverrideAllowed, false);
});

test('base url validation and normalisation', () => {
    assert.strictEqual(cfg.update({ publicBaseUrl: 'https://Logger.Dennisflix.nl/' }).publicBaseUrl, 'https://logger.dennisflix.nl');
    assert.strictEqual(cfg.update({ publicBaseUrl: 'http://localhost:9703' }).publicBaseUrl, 'http://localhost:9703');
    for (const u of ['http://example.com', 'ftp://x.nl', 'https://x.nl/path', 'https://x.nl/?a=1', 'https://u:p@x.nl', 'nonsense', 5]) {
        bad({ publicBaseUrl: u }, 'publicBaseUrl');
    }
    assert.strictEqual(cfg.update({ publicBaseUrl: null }).publicBaseUrl, '');
});

test('domains, session days, requireLogin validation', () => {
    assert.deepStrictEqual(cfg.update({ allowedDomains: [' Foo.NL ', 'foo.nl', 'bar.example.org'] }).allowedDomains, ['foo.nl', 'bar.example.org']);
    bad({ allowedDomains: ['nodot'] }, 'allowedDomains');
    bad({ allowedDomains: 'foo.nl' }, 'allowedDomains');
    bad({ allowedDomains: Array.from({ length: 51 }, (_, i) => `d${i}.nl`) }, 'allowedDomains');
    for (const d of [0, 91, 1.5, '30', null]) bad({ sessionDays: d }, 'sessionDays');
    assert.strictEqual(cfg.update({ sessionDays: 90 }).sessionDays, 90);
    bad({ requireLogin: 'yes' }, 'requireLogin');
    assert.strictEqual(cfg.update({ requireLogin: true }).requireLogin, true);
    assert.strictEqual(cfg.isLoginRequired(), true);
    bad({ nope: 1 }, 'nope');
    bad('x', 'body');
});

test('enabling a provider needs client id, secret and base url', () => {
    bad({ google: { enabled: true } });
    bad({ google: { enabled: true, clientId: 'abc.apps' } });
    bad({ publicBaseUrl: 'https://x.nl', google: { enabled: true, clientId: 'abc.apps' } }, 'google.clientSecret');
    const v = cfg.update({ publicBaseUrl: 'https://x.nl', google: { enabled: true, clientId: 'abc.apps', clientSecret: 'S3CR3T-value' } });
    assert.strictEqual(v.google.enabled, true);
    assert.strictEqual(v.google.secretConfigured, true);
    assert.strictEqual(v.google.redirectUri, 'https://x.nl/auth/app/oidc/google/callback');
    assert.ok(cfg.isProviderUsable('google'));
    // Removing the base url while enabled is refused.
    bad({ publicBaseUrl: null }, 'publicBaseUrl');
});

test('secrets: write-only, kept on empty, cleared explicitly, never in the view or errors', () => {
    cfg.update({ publicBaseUrl: 'https://x.nl', microsoft: { clientId: 'guid-1', clientSecret: 'MS-SECRET-1' } });
    cfg.update({ microsoft: { clientSecret: '' } });
    assert.strictEqual(cfg.getProvider('microsoft').clientSecret, 'MS-SECRET-1');
    assert.ok(!JSON.stringify(cfg.getSettingsView()).includes('MS-SECRET-1'));
    try {
        cfg.update({ microsoft: { clientSecret: 'has space SECRET-2' } });
        assert.fail('should throw');
    } catch (e) {
        assert.ok(!JSON.stringify(e).includes('SECRET-2') && !e.message.includes('SECRET-2'));
    }
    cfg.update({ microsoft: { clearClientSecret: true } });
    assert.strictEqual(cfg.getSettingsView().microsoft.secretConfigured, false);
    bad({ google: { clientSecret: 'x'.repeat(501) } }, 'google.clientSecret');
    bad({ google: { clientId: 'bad id!' } }, 'google.clientId');
});

test('microsoft tenant and allowed tenants', () => {
    const g = '9188040d-6c67-4c5b-b112-36a304b66dad';
    assert.strictEqual(cfg.update({ microsoft: { tenant: 'Consumers' } }).microsoft.tenant, 'consumers');
    assert.strictEqual(cfg.update({ microsoft: { tenant: g.toUpperCase() } }).microsoft.tenant, g);
    bad({ microsoft: { tenant: 'evil.example/x' } }, 'microsoft.tenant');
    assert.deepStrictEqual(cfg.update({ microsoft: { allowedTenantIds: [g.toUpperCase(), g] } }).microsoft.allowedTenantIds, [g]);
    bad({ microsoft: { allowedTenantIds: ['nope'] } });
    bad({ microsoft: { allowedTenantIds: Array.from({ length: 21 }, (_, i) => `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`) } });
});

test('discovery override fields are rejected and ignored without the env flag', () => {
    bad({ google: { discoveryOverride: 'http://mock/x' } }, 'google.discoveryOverride');
    t.db.prepare("INSERT INTO app_config (key,value) VALUES ('auth_google_discovery_override','http://evil/')").run();
    assert.strictEqual(cfg.getProvider('google').discoveryOverride, null);
    assert.ok(!('discoveryOverride' in cfg.getSettingsView().google));
    const on = createAuthConfig({ db: t.db, env: { AUTH_ALLOW_DISCOVERY_OVERRIDE: '1' } });
    assert.strictEqual(on.getProvider('google').discoveryOverride, 'http://evil/');
    on.update({ google: { discoveryOverride: 'http://mock-idp:9810/.well-known/openid-configuration' } });
    assert.ok(on.getSettingsView().discoveryOverrideAllowed);
});

test('an invalid patch writes nothing (atomic)', () => {
    bad({ requireLogin: true, sessionDays: 0 }, 'sessionDays');
    assert.strictEqual(cfg.isLoginRequired(), false);
});

test('clearing a secret leaves no trace in the db file after VACUUM', () => {
    cfg.update({ publicBaseUrl: 'https://x.nl', google: { clientId: 'cid', clientSecret: 'ZZ-UNIQUE-SECRET-ZZ' } });
    cfg.update({ google: { clearClientSecret: true } });
    t.db.exec('VACUUM');
    assert.ok(!fs.readFileSync(t.file).includes('ZZ-UNIQUE-SECRET-ZZ'));
});
