/**
 * Typed access to the frontend-login settings stored in `app_config`
 * (design §3.1). A factory over an injected `db`. Secrets (provider client
 * secrets) are stored here like the Telegram token, are write-only through
 * `update()` and are never part of any view returned by this module.
 */
const { normalizeDomain } = require('../auth/email');
const { inTransaction } = require('../auth/user-service');

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CLIENT_ID_RE = /^[A-Za-z0-9._~-]{1,200}$/;
const TENANT_KEYWORDS = ['common', 'organizations', 'consumers'];
const PROVIDERS = ['google', 'microsoft'];
const MAX_DOMAINS = 50;
const MAX_TENANTS = 20;

class AuthConfigError extends Error {
    constructor(field, error) {
        super(error);
        this.name = 'AuthConfigError';
        this.field = field;
        this.error = error;
    }
}

const K = {
    requireLogin: 'auth_require_login',
    baseUrl: 'auth_public_base_url',
    domains: 'auth_allowed_domains',
    days: 'auth_session_days',
    gEnabled: 'auth_google_enabled',
    gId: 'auth_google_client_id',
    gSecret: 'auth_google_client_secret',
    gOverride: 'auth_google_discovery_override',
    mEnabled: 'auth_microsoft_enabled',
    mId: 'auth_microsoft_client_id',
    mSecret: 'auth_microsoft_client_secret',
    mTenant: 'auth_microsoft_tenant',
    mTenants: 'auth_microsoft_allowed_tenants',
    mOverride: 'auth_microsoft_discovery_override',
};

/** Validate and normalise the public base URL to its origin. */
function normalizeBaseUrl(raw) {
    if (typeof raw !== 'string') {
        throw new AuthConfigError('publicBaseUrl', 'publicBaseUrl must be a string');
    }
    let url;
    try {
        url = new URL(raw.trim());
    } catch {
        throw new AuthConfigError('publicBaseUrl', 'publicBaseUrl must be a valid URL');
    }
    const localHosts = ['localhost', '127.0.0.1', '[::1]'];
    const okScheme =
        url.protocol === 'https:' ||
        (url.protocol === 'http:' && localHosts.includes(url.hostname));
    if (!okScheme) {
        throw new AuthConfigError(
            'publicBaseUrl',
            'publicBaseUrl must be https (http is only allowed for localhost)'
        );
    }
    if (
        url.username ||
        url.password ||
        (url.pathname !== '/' && url.pathname !== '') ||
        url.search ||
        url.hash
    ) {
        throw new AuthConfigError(
            'publicBaseUrl',
            'publicBaseUrl must be an origin only (no path, query or credentials)'
        );
    }
    return url.origin;
}

function normalizeGuidList(field, raw) {
    if (!Array.isArray(raw)) {
        throw new AuthConfigError(field, `${field} must be an array`);
    }
    const out = [];
    for (const v of raw) {
        const g = typeof v === 'string' ? v.trim().toLowerCase() : '';
        if (!GUID_RE.test(g)) {
            throw new AuthConfigError(field, `${field} must contain tenant GUIDs`);
        }
        if (!out.includes(g)) {
            out.push(g);
        }
    }
    if (out.length > MAX_TENANTS) {
        throw new AuthConfigError(field, `at most ${MAX_TENANTS} tenant IDs`);
    }
    return out;
}

function csv(v) {
    return v ? v.split(',').filter(Boolean) : [];
}

/**
 * @param {object} opts
 * @param {import('node:sqlite').DatabaseSync} opts.db
 * @param {NodeJS.ProcessEnv} [opts.env] read ONCE at creation (process start)
 */
function createAuthConfig({ db, env = process.env }) {
    const discoveryOverrideAllowed = env.AUTH_ALLOW_DISCOVERY_OVERRIDE === '1';

    const get = (key) => {
        const row = db.prepare('SELECT value FROM app_config WHERE key = ?').get(key);
        return row ? row.value : undefined;
    };
    const put = (key, value) =>
        db
            .prepare(
                `INSERT INTO app_config (key, value) VALUES (?, ?)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value`
            )
            .run(key, String(value));
    const del = (key) => db.prepare('DELETE FROM app_config WHERE key = ?').run(key);

    const isLoginRequired = () => get(K.requireLogin) === 'true';
    const getBaseUrl = () => get(K.baseUrl) || null;
    const getAllowedDomains = () => csv(get(K.domains));
    function getSessionDays() {
        const n = Number(get(K.days));
        return Number.isInteger(n) && n >= 1 && n <= 90 ? n : 30;
    }

    function getProvider(id) {
        if (id === 'google') {
            return {
                id,
                enabled: get(K.gEnabled) === 'true',
                clientId: get(K.gId) || '',
                clientSecret: get(K.gSecret) || '',
                discoveryOverride: discoveryOverrideAllowed ? get(K.gOverride) || null : null,
            };
        }
        if (id === 'microsoft') {
            return {
                id,
                enabled: get(K.mEnabled) === 'true',
                clientId: get(K.mId) || '',
                clientSecret: get(K.mSecret) || '',
                tenant: get(K.mTenant) || 'common',
                allowedTenantIds: csv(get(K.mTenants)),
                discoveryOverride: discoveryOverrideAllowed ? get(K.mOverride) || null : null,
            };
        }
        return null;
    }

    function isProviderUsable(id) {
        const p = getProvider(id);
        return !!(p && p.enabled && p.clientId && p.clientSecret && getBaseUrl());
    }

    function getRedirectUri(id) {
        const base = getBaseUrl();
        return base ? `${base}/auth/app/oidc/${id}/callback` : null;
    }

    /** Whitelisted, secret-free view for the admin settings screen. */
    function getSettingsView() {
        const g = getProvider('google');
        const m = getProvider('microsoft');
        const view = {
            requireLogin: isLoginRequired(),
            publicBaseUrl: getBaseUrl() || '',
            allowedDomains: getAllowedDomains(),
            sessionDays: getSessionDays(),
            google: {
                enabled: g.enabled,
                clientId: g.clientId,
                secretConfigured: !!g.clientSecret,
                redirectUri: getRedirectUri('google'),
            },
            microsoft: {
                enabled: m.enabled,
                clientId: m.clientId,
                secretConfigured: !!m.clientSecret,
                tenant: m.tenant,
                allowedTenantIds: m.allowedTenantIds,
                redirectUri: getRedirectUri('microsoft'),
            },
            discoveryOverrideAllowed,
        };
        if (discoveryOverrideAllowed) {
            view.google.discoveryOverride = g.discoveryOverride || '';
            view.microsoft.discoveryOverride = m.discoveryOverride || '';
        }
        return view;
    }

    const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

    function checkKeys(obj, allowed, prefix) {
        for (const k of Object.keys(obj)) {
            if (!allowed.includes(k)) {
                throw new AuthConfigError(prefix ? `${prefix}.${k}` : k, 'unknown field');
            }
        }
    }

    /** Validate one provider patch into a list of db operations. */
    function planProvider(id, patch, ops, state) {
        const label = id;
        if (!isObj(patch)) {
            throw new AuthConfigError(label, `${label} must be an object`);
        }
        const allowed = ['enabled', 'clientId', 'clientSecret', 'clearClientSecret'];
        if (id === 'microsoft') {
            allowed.push('tenant', 'allowedTenantIds');
        }
        if (discoveryOverrideAllowed) {
            allowed.push('discoveryOverride');
        }
        checkKeys(patch, allowed, label);
        const key = id === 'google'
            ? { en: K.gEnabled, id: K.gId, secret: K.gSecret, override: K.gOverride }
            : { en: K.mEnabled, id: K.mId, secret: K.mSecret, override: K.mOverride };
        const cur = getProvider(id);
        const next = { enabled: cur.enabled, clientId: cur.clientId, hasSecret: !!cur.clientSecret };

        if (patch.enabled !== undefined) {
            if (typeof patch.enabled !== 'boolean') {
                throw new AuthConfigError(`${label}.enabled`, 'enabled must be a boolean');
            }
            next.enabled = patch.enabled;
            ops.push(() => put(key.en, patch.enabled));
        }
        if (patch.clientId !== undefined) {
            if (typeof patch.clientId !== 'string' || (patch.clientId !== '' && !CLIENT_ID_RE.test(patch.clientId))) {
                throw new AuthConfigError(`${label}.clientId`, 'clientId has an invalid format');
            }
            next.clientId = patch.clientId;
            ops.push(() => (patch.clientId ? put(key.id, patch.clientId) : del(key.id)));
        }
        if (patch.clearClientSecret !== undefined && typeof patch.clearClientSecret !== 'boolean') {
            throw new AuthConfigError(`${label}.clearClientSecret`, 'clearClientSecret must be a boolean');
        }
        if (patch.clientSecret !== undefined) {
            const s = patch.clientSecret;
            // Note: never echo the value in the error.
            // eslint-disable-next-line no-control-regex
            if (typeof s !== 'string' || s.length > 500 || /[\s\u0000-\u001f\u007f]/.test(s)) {
                throw new AuthConfigError(`${label}.clientSecret`, 'clientSecret has an invalid format');
            }
            if (s !== '') {
                next.hasSecret = true;
                ops.push(() => put(key.secret, s));
            }
        }
        if (patch.clearClientSecret === true && !patch.clientSecret) {
            next.hasSecret = false;
            ops.push(() => {
                // Overwrite freed pages so the old secret does not linger.
                db.exec('PRAGMA secure_delete = ON');
                del(key.secret);
            });
        }
        if (id === 'microsoft') {
            if (patch.tenant !== undefined) {
                const t = typeof patch.tenant === 'string' ? patch.tenant.trim().toLowerCase() : '';
                if (!TENANT_KEYWORDS.includes(t) && !GUID_RE.test(t)) {
                    throw new AuthConfigError('microsoft.tenant', 'tenant must be common, organizations, consumers or a GUID');
                }
                ops.push(() => put(K.mTenant, t));
            }
            if (patch.allowedTenantIds !== undefined) {
                const list = normalizeGuidList('microsoft.allowedTenantIds', patch.allowedTenantIds);
                ops.push(() => (list.length ? put(K.mTenants, list.join(',')) : del(K.mTenants)));
            }
        }
        if (discoveryOverrideAllowed && patch.discoveryOverride !== undefined) {
            const v = patch.discoveryOverride;
            if (v === null || v === '') {
                ops.push(() => del(key.override));
            } else {
                let ok = false;
                try {
                    ok = ['http:', 'https:'].includes(new URL(v).protocol);
                } catch {
                    ok = false;
                }
                if (!ok) {
                    throw new AuthConfigError(`${label}.discoveryOverride`, 'discoveryOverride must be a URL');
                }
                ops.push(() => put(key.override, v));
            }
        }
        state[id] = next;
    }

    /**
     * Apply a partial settings patch atomically. Throws AuthConfigError
     * {field, error} on invalid input; the message never contains a secret.
     */
    function update(patch) {
        if (!isObj(patch)) {
            throw new AuthConfigError('body', 'body must be an object');
        }
        checkKeys(patch, ['requireLogin', 'publicBaseUrl', 'allowedDomains', 'sessionDays', 'google', 'microsoft'], '');
        const ops = [];
        const state = {};
        let base = getBaseUrl();

        if (patch.requireLogin !== undefined) {
            if (typeof patch.requireLogin !== 'boolean') {
                throw new AuthConfigError('requireLogin', 'requireLogin must be a boolean');
            }
            ops.push(() => put(K.requireLogin, patch.requireLogin));
        }
        if (patch.publicBaseUrl !== undefined) {
            if (patch.publicBaseUrl === null || patch.publicBaseUrl === '') {
                base = null;
                ops.push(() => del(K.baseUrl));
            } else {
                const origin = normalizeBaseUrl(patch.publicBaseUrl);
                base = origin;
                ops.push(() => put(K.baseUrl, origin));
            }
        }
        if (patch.allowedDomains !== undefined) {
            if (!Array.isArray(patch.allowedDomains)) {
                throw new AuthConfigError('allowedDomains', 'allowedDomains must be an array');
            }
            const list = [];
            for (const d of patch.allowedDomains) {
                const n = normalizeDomain(d);
                if (!n) {
                    throw new AuthConfigError('allowedDomains', 'allowedDomains contains an invalid domain');
                }
                if (!list.includes(n)) {
                    list.push(n);
                }
            }
            if (list.length > MAX_DOMAINS) {
                throw new AuthConfigError('allowedDomains', `at most ${MAX_DOMAINS} domains`);
            }
            ops.push(() => (list.length ? put(K.domains, list.join(',')) : del(K.domains)));
        }
        if (patch.sessionDays !== undefined) {
            const n = patch.sessionDays;
            if (!Number.isInteger(n) || n < 1 || n > 90) {
                throw new AuthConfigError('sessionDays', 'sessionDays must be an integer between 1 and 90');
            }
            ops.push(() => put(K.days, n));
        }
        for (const id of PROVIDERS) {
            if (patch[id] !== undefined) {
                planProvider(id, patch[id], ops, state);
            }
        }

        // Cross-field rule on the resulting state: enabled needs id + secret + base URL.
        for (const id of PROVIDERS) {
            const cur = getProvider(id);
            const s = state[id] || { enabled: cur.enabled, clientId: cur.clientId, hasSecret: !!cur.clientSecret };
            if (s.enabled && !(s.clientId && s.hasSecret && base)) {
                const field = !s.clientId ? `${id}.clientId` : !s.hasSecret ? `${id}.clientSecret` : 'publicBaseUrl';
                throw new AuthConfigError(field, `${id} needs a client ID, a client secret and a public base URL before it can be enabled`);
            }
        }

        inTransaction(db, () => {
            for (const op of ops) {
                op();
            }
        });
        return getSettingsView();
    }

    return {
        K,
        discoveryOverrideAllowed,
        isLoginRequired,
        getBaseUrl,
        getAllowedDomains,
        getSessionDays,
        getProvider,
        isProviderUsable,
        getRedirectUri,
        getSettingsView,
        update,
    };
}

module.exports = { createAuthConfig, AuthConfigError, normalizeBaseUrl };
