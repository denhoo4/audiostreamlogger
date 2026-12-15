/**
 * Mock OIDC provider for tests and the e2e stack. One http server speaks for
 * both providers under /google and /microsoft:
 *   GET  /<p>/.well-known/openid-configuration
 *   GET  /jwks
 *   GET  /<p>/authorize   records the request, 302s to redirect_uri with code+state
 *   POST /<p>/token       checks code, PKCE verifier, client secret, redirect_uri
 *                         and returns an id_token signed with the test key
 * The claims of the NEXT token are controlled through setClaims() (or
 * POST /__claims in the CLI wrapper); `tamper` options produce bad tokens.
 */
const http = require('node:http');
const crypto = require('node:crypto');
const jose = require('jose');

const b64url = (b) => Buffer.from(b).toString('base64url');

async function createMockIdp({ port = 0, host = '127.0.0.1', publicBase } = {}) {
    const { publicKey, privateKey } = await jose.generateKeyPair('RS256', { extractable: true });
    const other = await jose.generateKeyPair('RS256');
    const jwk = { ...(await jose.exportJWK(publicKey)), kid: 'mock-1', alg: 'RS256', use: 'sig' };
    const codes = new Map();
    const state = {
        base: publicBase || null,
        claims: {}, // overrides merged into the next id_token
        options: {}, // {alg, signWithOtherKey, tamperSignature, kid, noId, status}
        clientSecret: 'mock-client-secret',
        authorizeRequests: [],
        discoveryRequests: 0,
        tokenRequests: 0,
    };

    const issuerFor = (p) => (p === 'google' ? `${state.base}/google` : `${state.base}/microsoft/{tenantid}/v2.0`);

    async function mintToken(p, entry) {
        const now = Math.floor(Date.now() / 1000);
        const tid = state.claims.tid || '9188040d-6c67-4c5b-b112-36a304b66dad';
        const defaults = {
            iss: p === 'google' ? `${state.base}/google` : `${state.base}/microsoft/${tid}/v2.0`,
            aud: entry.client_id,
            sub: 'mock-subject-1',
            email: 'listener@example.org',
            nonce: entry.nonce,
            iat: now,
            exp: now + 300,
        };
        if (p === 'google') defaults.email_verified = true;
        else defaults.tid = tid;
        const claims = { ...defaults, ...state.claims };
        for (const k of Object.keys(claims)) {
            if (claims[k] === null) delete claims[k];
        }
        const opt = state.options;
        let token;
        if (opt.alg === 'none') {
            const h = b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }));
            token = `${h}.${b64url(JSON.stringify(claims))}.`;
        } else if (opt.alg === 'HS256') {
            // Confusion attack: HMAC signed with the public JWK as the secret.
            token = await new jose.SignJWT(claims)
                .setProtectedHeader({ alg: 'HS256', kid: 'mock-1' })
                .sign(new TextEncoder().encode(JSON.stringify(jwk)));
        } else {
            token = await new jose.SignJWT(claims)
                .setProtectedHeader({ alg: 'RS256', kid: opt.kid || 'mock-1' })
                .sign(opt.signWithOtherKey ? other.privateKey : privateKey);
        }
        if (opt.tamperSignature) {
            const parts = token.split('.');
            const sig = Buffer.from(parts[2], 'base64url');
            sig[0] ^= 0xff;
            parts[2] = sig.toString('base64url');
            token = parts.join('.');
        }
        return token;
    }

    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://x');
        const send = (code, obj, headers = {}) => {
            res.writeHead(code, { 'Content-Type': 'application/json', ...headers });
            res.end(JSON.stringify(obj));
        };
        const m = url.pathname.match(/^\/(google|microsoft)\/(.*)$/);
        try {
            if (url.pathname === '/jwks') return send(200, { keys: [jwk] });
            if (url.pathname === '/__claims' && req.method === 'POST') {
                let body = '';
                for await (const c of req) body += c;
                const parsed = JSON.parse(body || '{}');
                state.claims = parsed.claims || {};
                state.options = parsed.options || {};
                return send(200, { ok: true });
            }
            if (m && m[2] === '.well-known/openid-configuration') {
                state.discoveryRequests += 1;
                return send(200, {
                    issuer: issuerFor(m[1]),
                    authorization_endpoint: `${state.base}/${m[1]}/authorize`,
                    token_endpoint: `${state.base}/${m[1]}/token`,
                    jwks_uri: `${state.base}/jwks`,
                });
            }
            if (m && m[2] === 'authorize') {
                const q = Object.fromEntries(url.searchParams);
                state.authorizeRequests.push(q);
                const code = b64url(crypto.randomBytes(16));
                codes.set(code, q);
                const back = new URL(q.redirect_uri);
                back.searchParams.set('code', code);
                back.searchParams.set('state', q.state);
                res.writeHead(302, { Location: back.toString() });
                return res.end();
            }
            if (m && m[2] === 'token' && req.method === 'POST') {
                state.tokenRequests += 1;
                let body = '';
                for await (const c of req) body += c;
                const f = new URLSearchParams(body);
                const entry = codes.get(f.get('code'));
                codes.delete(f.get('code'));
                const challenge = b64url(crypto.createHash('sha256').update(f.get('code_verifier') || '').digest());
                if (!entry || f.get('client_secret') !== state.clientSecret || f.get('redirect_uri') !== entry.redirect_uri ||
                    challenge !== entry.code_challenge || f.get('client_id') !== entry.client_id) {
                    return send(400, { error: 'invalid_grant' });
                }
                if (state.options.status) return send(state.options.status, { error: 'server_error' });
                return send(200, { access_token: 'x', token_type: 'Bearer', id_token: await mintToken(m[1], entry) });
            }
            return send(404, { error: 'not found' });
        } catch (err) {
            return send(500, { error: String(err.message) });
        }
    });
    await new Promise((r) => server.listen(port, host, r));
    const actual = server.address().port;
    if (!state.base) state.base = `http://${host}:${actual}`;

    return {
        server,
        state,
        base: () => state.base,
        port: actual,
        discoveryUrl: (p) => `${state.base}/${p}/.well-known/openid-configuration`,
        setClaims(claims = {}, options = {}) {
            state.claims = claims;
            state.options = options;
        },
        reset() {
            state.claims = {};
            state.options = {};
        },
        close: () => new Promise((r) => server.close(r)),
    };
}

module.exports = { createMockIdp };
