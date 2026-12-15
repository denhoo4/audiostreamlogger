/**
 * OIDC authorization-code flow with PKCE for Google and Microsoft (design §5).
 * The flow itself (discovery, authorize URL, token POST) is plain `fetch`; the
 * id_token signature and claims are verified by `jose` (JWKS fetch/cache and
 * rotation included).
 *
 * Security properties: state + nonce + PKCE S256 + a browser-binding cookie
 * (binder), single-use flows, RS256 only, issuer/audience/expiry enforced,
 * discovery endpoints pinned to the provider's hosts, redirect URIs built from
 * the configured base URL only. The test-only discovery override is honoured
 * solely when AUTH_ALLOW_DISCOVERY_OVERRIDE=1 (see services/auth-config.js).
 */
const crypto = require('node:crypto');
const jose = require('jose');
const log = require('../lib/log');
const { sanitizeNext } = require('./next');
const { googlePolicy, microsoftPolicy, GUID_RE } = require('./oidc-policy');
const { inTransaction } = require('./user-service');

const FLOW_TTL_MS = 10 * 60 * 1000;
const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const DISCOVERY_STALE_MAX_MS = 24 * 60 * 60 * 1000;
const MAX_BODY = 64 * 1024;

const GOOGLE_HOSTS = ['accounts.google.com', 'googleapis.com'];
const MICROSOFT_HOSTS = ['login.microsoftonline.com'];
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

const sha256hex = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const b64url = (buf) => Buffer.from(buf).toString('base64url');

class OidcError extends Error {
    constructor(code, message) {
        super(message || code);
        this.name = 'OidcError';
        this.code = code;
    }
}

/**
 * An endpoint is acceptable when it is https, has no userinfo, uses the default
 * port and its host is a pinned host or a subdomain of one. A bare endsWith is
 * forbidden (it would accept evilgoogleapis.com).
 */
function isPinnedEndpoint(value, hosts) {
    let u;
    try {
        u = new URL(value);
    } catch {
        return false;
    }
    if (u.protocol !== 'https:' || u.username || u.password || u.port !== '') {
        return false;
    }
    const host = u.hostname.toLowerCase();
    return hosts.some((s) => host === s || host.endsWith(`.${s}`));
}

function constantTimeEqual(a, b) {
    const x = Buffer.from(String(a));
    const y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {ReturnType<import('../services/auth-config').createAuthConfig>} deps.authConfig
 * @param {ReturnType<import('./user-service').createUserService>} deps.users
 * @param {typeof fetch} [deps.fetchImpl]
 * @param {() => number} [deps.clock]
 */
function createOidc({ db, authConfig, users, fetchImpl = globalThis.fetch, clock = Date.now }) {
    const discoveryCache = new Map(); // url -> {doc, at}
    const jwksCache = new Map(); // jwks_uri -> remote key set

    async function fetchJson(url, init = {}, timeoutMs = 5000) {
        const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
        const text = await res.text();
        if (text.length > MAX_BODY) {
            throw new OidcError('response_too_large');
        }
        let json;
        try {
            json = JSON.parse(text);
        } catch {
            json = null;
        }
        return { status: res.status, json };
    }

    function discoveryUrl(provider, cfg) {
        if (cfg.discoveryOverride) {
            return { url: cfg.discoveryOverride, override: true };
        }
        if (provider === 'google') {
            return { url: 'https://accounts.google.com/.well-known/openid-configuration', override: false };
        }
        const tenant = cfg.tenant || 'common';
        if (!['common', 'organizations', 'consumers'].includes(tenant) && !GUID_RE.test(tenant)) {
            throw new OidcError('bad_tenant');
        }
        return {
            url: `https://login.microsoftonline.com/${tenant}/v2.0/.well-known/openid-configuration`,
            override: false,
        };
    }

    async function discover(provider, cfg) {
        const { url, override } = discoveryUrl(provider, cfg);
        const cached = discoveryCache.get(url);
        const now = clock();
        if (cached && now - cached.at < DISCOVERY_TTL_MS) {
            return { doc: cached.doc, override };
        }
        try {
            const { status, json } = await fetchJson(url);
            if (status !== 200 || !json) {
                throw new OidcError('discovery_failed');
            }
            const hosts = provider === 'google' ? GOOGLE_HOSTS : MICROSOFT_HOSTS;
            for (const k of ['issuer', 'authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
                if (typeof json[k] !== 'string' || !json[k]) {
                    throw new OidcError('discovery_invalid');
                }
            }
            if (!override) {
                for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
                    if (!isPinnedEndpoint(json[k], hosts)) {
                        throw new OidcError('discovery_endpoint_rejected');
                    }
                }
            }
            const doc = {
                issuer: json.issuer,
                authorization_endpoint: json.authorization_endpoint,
                token_endpoint: json.token_endpoint,
                jwks_uri: json.jwks_uri,
            };
            discoveryCache.set(url, { doc, at: now });
            return { doc, override };
        } catch (err) {
            if (cached && now - cached.at < DISCOVERY_STALE_MAX_MS) {
                log.warn(`auth: oidc discovery refresh failed for ${provider}; using the last good copy`);
                return { doc: cached.doc, override };
            }
            throw err;
        }
    }

    function remoteKeys(jwksUri) {
        let set = jwksCache.get(jwksUri);
        if (!set) {
            set = jose.createRemoteJWKSet(new URL(jwksUri), { timeoutDuration: 5000 });
            jwksCache.set(jwksUri, set);
        }
        return set;
    }

    /**
     * Begin a flow. Returns {location, binder} or null when the provider is
     * unavailable (disabled, incomplete, or no base URL).
     */
    async function start(provider, nextRaw) {
        if (!['google', 'microsoft'].includes(provider) || !authConfig.isProviderUsable(provider)) {
            return null;
        }
        const cfg = authConfig.getProvider(provider);
        const { doc } = await discover(provider, cfg);
        const state = b64url(crypto.randomBytes(32));
        const nonce = b64url(crypto.randomBytes(32));
        const verifier = b64url(crypto.randomBytes(32));
        const binder = b64url(crypto.randomBytes(32));
        const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
        db.prepare(
            `INSERT INTO app_oidc_flows
               (state_hash, provider, nonce, code_verifier, binder_hash, next, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(sha256hex(state), provider, nonce, verifier, sha256hex(binder), sanitizeNext(nextRaw), clock() + FLOW_TTL_MS);

        const url = new URL(doc.authorization_endpoint);
        const params = {
            response_type: 'code',
            client_id: cfg.clientId,
            redirect_uri: authConfig.getRedirectUri(provider),
            scope: 'openid email profile',
            state,
            nonce,
            code_challenge: challenge,
            code_challenge_method: 'S256',
            prompt: 'select_account',
        };
        if (provider === 'microsoft') {
            params.response_mode = 'query';
        }
        for (const [k, v] of Object.entries(params)) {
            url.searchParams.set(k, v);
        }
        return { location: url.toString(), binder };
    }

    /** Verify the id_token and apply the provider policy. */
    async function verifyIdToken(provider, cfg, doc, override, idToken, expectedNonce) {
        const keys = remoteKeys(doc.jwks_uri);
        const base = {
            algorithms: ['RS256'],
            audience: cfg.clientId,
            clockTolerance: 60,
            requiredClaims: ['exp'],
        };
        let payload;
        if (provider === 'google') {
            const issuer = override ? doc.issuer : GOOGLE_ISSUERS;
            ({ payload } = await jose.jwtVerify(idToken, keys, { ...base, issuer }));
        } else {
            // tid is read unverified ONLY to choose the expected issuer; the
            // signature check below proves it and we assert it afterwards.
            const unverified = jose.decodeJwt(idToken);
            const tid = typeof unverified.tid === 'string' ? unverified.tid.toLowerCase() : '';
            if (!GUID_RE.test(tid)) {
                throw new OidcError('bad_tid');
            }
            const issuer = override
                ? doc.issuer.replace('{tenantid}', tid)
                : `https://login.microsoftonline.com/${tid}/v2.0`;
            ({ payload } = await jose.jwtVerify(idToken, keys, { ...base, issuer }));
            if (String(payload.tid).toLowerCase() !== tid) {
                throw new OidcError('tid_mismatch');
            }
        }
        if (typeof payload.nonce !== 'string' || !constantTimeEqual(payload.nonce, expectedNonce)) {
            throw new OidcError('nonce_mismatch');
        }
        if (provider === 'google') {
            return googlePolicy(payload);
        }
        return microsoftPolicy(payload, {
            tenant: cfg.tenant,
            allowedTenantIds: cfg.allowedTenantIds,
            allowedDomains: authConfig.getAllowedDomains(),
        });
    }

    /**
     * Finish a flow. Returns {status:'active'|'pending'|'blocked'|'not_allowed'|'error',
     * user?, next?}. Never throws; failures are logged without tokens or claims.
     */
    async function callback(provider, { code, state, error }, binderCookie) {
        if (error) {
            log.warn(`auth: idp error provider=${provider} code=${String(error).slice(0, 60).replace(/[^\w.-]/g, '')}`);
            return { status: 'error' };
        }
        try {
            if (typeof state !== 'string' || !state || state.length > 200 || typeof code !== 'string' || !code || code.length > 2048) {
                throw new OidcError('bad_request');
            }
            // Single use: load and delete in one go, whatever happens next.
            const flow = inTransaction(db, () => {
                const row = db.prepare('SELECT * FROM app_oidc_flows WHERE state_hash = ?').get(sha256hex(state));
                if (row) {
                    db.prepare('DELETE FROM app_oidc_flows WHERE state_hash = ?').run(row.state_hash);
                }
                return row;
            });
            if (!flow) throw new OidcError('unknown_state');
            if (flow.expires_at <= clock()) throw new OidcError('flow_expired');
            if (flow.provider !== provider) throw new OidcError('provider_mismatch');
            if (typeof binderCookie !== 'string' || !constantTimeEqual(sha256hex(binderCookie), flow.binder_hash)) {
                throw new OidcError('binder_mismatch');
            }
            if (!authConfig.isProviderUsable(provider)) throw new OidcError('provider_unavailable');

            const cfg = authConfig.getProvider(provider);
            const { doc, override } = await discover(provider, cfg);
            const form = new URLSearchParams({
                grant_type: 'authorization_code',
                code,
                redirect_uri: authConfig.getRedirectUri(provider),
                client_id: cfg.clientId,
                client_secret: cfg.clientSecret,
                code_verifier: flow.code_verifier,
            });
            const { status, json } = await fetchJson(
                doc.token_endpoint,
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
                    body: form.toString(),
                },
                8000
            );
            if (status !== 200 || !json || typeof json.id_token !== 'string') {
                throw new OidcError('token_exchange_failed');
            }
            const policy = await verifyIdToken(provider, cfg, doc, override, json.id_token, flow.nonce);
            if (!policy.ok) {
                log.warn(`auth: oidc sign-in rejected provider=${provider} reason=${policy.reason}`);
                return { status: 'not_allowed' };
            }
            const result = users.signInWithIdentity(policy.identity);
            const next = sanitizeNext(flow.next);
            if (result.outcome === 'active') {
                return { status: 'active', user: result.user, next };
            }
            return { status: result.outcome, next };
        } catch (err) {
            log.error(`auth: oidc callback failed provider=${provider} class=${err.code || err.name}`);
            return { status: 'error' };
        }
    }

    return { start, callback, discover };
}

module.exports = {
    createOidc,
    isPinnedEndpoint,
    OidcError,
    FLOW_TTL_MS,
    GOOGLE_HOSTS,
    MICROSOFT_HOSTS,
};
