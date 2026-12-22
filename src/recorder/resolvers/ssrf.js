/**
 * SSRF guard + guarded HTTP fetch for every resolver request (page scans,
 * sniffing, token verification, NPO). Direct-by-path user URLs (".m3u8" typed
 * by the admin) are the only documented exception: they go straight to ffmpeg.
 *
 *  - http/https only, no userinfo.
 *  - DNS is resolved here and EVERY address must pass isBlockedAddress; the
 *    request then connects to the vetted address (custom `lookup`), so a second
 *    DNS answer (rebinding) is never used.
 *  - Redirects are followed manually (max 5), each hop is re-validated.
 *  - Size, time and content-type limits.
 *  - ALLOW_PRIVATE_SOURCE_HOSTS (comma separated hostnames / IPv4 CIDRs, empty by
 *    default, read at call time) lets an isolated test stack reach local hosts.
 * KEEP IN SYNC with src/recorder/resolvers/ssrf.js (separate Docker contexts,
 * a parity test compares the two files).
 */
const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');

const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15000;
const TOTAL_TIMEOUT_MS = 30000;
const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

class SsrfBlockedError extends Error {
    constructor(message = 'address not allowed') {
        super(message);
        this.name = 'SsrfBlockedError';
    }
}
class FetchError extends Error {
    constructor(message) {
        super(message);
        this.name = 'FetchError';
    }
}

function ip4ToInt(ip) {
    const p = ip.split('.').map(Number);
    return (((p[0] * 256 + p[1]) * 256 + p[2]) * 256 + p[3]) >>> 0;
}
function cidr4(text) {
    const [base, bits = '32'] = text.split('/');
    const n = Number(bits);
    const mask = n === 0 ? 0 : (0xffffffff << (32 - n)) >>> 0;
    return { net: ip4ToInt(base) & mask, mask };
}
const BLOCKED_V4 = [
    '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
    '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.168.0.0/16', '198.18.0.0/15',
    '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
].map(cidr4);
function inCidr4(ip, c) {
    return ((ip4ToInt(ip) & c.mask) >>> 0) === (c.net >>> 0);
}

/** Expand an IPv6 literal to 8 16-bit groups, or null. */
function parseV6(ip) {
    let text = ip.toLowerCase().split('%')[0];
    const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
    if (dotted) {
        if (!net.isIPv4(dotted[1])) {
            return null;
        }
        const n = ip4ToInt(dotted[1]);
        text = `${text.slice(0, dotted.index)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
    }
    const halves = text.split('::');
    if (halves.length > 2) {
        return null;
    }
    const head = halves[0] === '' ? [] : halves[0].split(':');
    const tail = halves.length === 2 && halves[1] !== '' ? halves[1].split(':') : [];
    const missing = 8 - head.length - tail.length;
    if ((halves.length === 1 && missing !== 0) || missing < 0) {
        return null;
    }
    const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail].map((g) => parseInt(g, 16));
    return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}
function v4FromGroups(hi, lo) {
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** True when `address` (v4 or v6 literal) must not be contacted. Unparseable = blocked. */
function isBlockedAddress(address) {
    const kind = net.isIP(address);
    if (kind === 4) {
        return BLOCKED_V4.some((c) => inCidr4(address, c));
    }
    if (kind !== 6) {
        return true;
    }
    const g = parseV6(address);
    if (!g) {
        return true;
    }
    // ::, ::1 and the deprecated IPv4-compatible range, IPv4-mapped, NAT64: check the embedded v4.
    const first96Zero = g.slice(0, 6).every((x) => x === 0);
    const mapped = g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff;
    const nat64 = g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0);
    if (first96Zero || mapped || nat64) {
        return isBlockedAddress(v4FromGroups(g[6], g[7]));
    }
    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10
    if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32
    return false;
}

function allowRules(env) {
    return String((env || process.env).ALLOW_PRIVATE_SOURCE_HOSTS || '')
        .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}
function isAllowed(host, address, rules) {
    return rules.some((r) => {
        if (r === host) return true;
        if (/^\d+\.\d+\.\d+\.\d+(\/\d+)?$/.test(r) && net.isIPv4(address)) {
            return inCidr4(address, cidr4(r));
        }
        return false;
    });
}

/** Validate scheme/userinfo and return the parsed URL, or throw SsrfBlockedError. */
function parseGuardedUrl(urlStr) {
    let u;
    try {
        u = new URL(urlStr);
    } catch {
        throw new SsrfBlockedError('invalid url');
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        throw new SsrfBlockedError('scheme not allowed');
    }
    if (u.username || u.password) {
        throw new SsrfBlockedError('credentials in url not allowed');
    }
    return u;
}

/** Resolve the host and return one vetted {address,family}; every answer must pass. */
async function vetHost(u, { lookup, env }) {
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const rules = allowRules(env);
    let answers;
    if (net.isIP(host)) {
        answers = [{ address: host, family: net.isIP(host) }];
    } else {
        try {
            answers = await lookup(host, { all: true });
        } catch {
            throw new FetchError('dns lookup failed');
        }
    }
    if (!Array.isArray(answers) || answers.length === 0) {
        throw new FetchError('dns lookup failed');
    }
    for (const a of answers) {
        if (isBlockedAddress(a.address) && !isAllowed(host, a.address, rules)) {
            throw new SsrfBlockedError('address not allowed');
        }
    }
    return answers[0];
}

function defaultTransport(u, options, onResponse) {
    const mod = u.protocol === 'https:' ? https : http;
    return mod.request(u, options, onResponse);
}

function bodyAllowed(types, contentType) {
    if (!types) return true;
    const t = String(contentType || '').split(';')[0].trim().toLowerCase();
    return types.some((x) => (x.endsWith('/') ? t.startsWith(x) : t === x));
}

function once(u, init, vetted, { request, deadline, bodyCap }) {
    return new Promise((resolve, reject) => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
            reject(new FetchError('timed out'));
            return;
        }
        const options = {
            method: init.method || 'GET',
            headers: { 'User-Agent': BROWSER_UA, 'Accept-Encoding': 'identity', ...(init.headers || {}) },
            // Connect to the address that passed the blocklist, never re-resolve.
            lookup: (_h, opts, cb) => {
                if (opts && opts.all) cb(null, [{ address: vetted.address, family: vetted.family }]);
                else cb(null, vetted.address, vetted.family);
            },
            timeout: Math.min(REQUEST_TIMEOUT_MS, remaining),
        };
        let done = false;
        const fail = (err) => {
            if (!done) {
                done = true;
                reject(err);
            }
        };
        const req = request(u, options, (res) => {
            const status = res.statusCode;
            const headers = res.headers || {};
            const isRedirect = status >= 300 && status < 400 && headers.location;
            const readBody = !isRedirect && init.readBody !== false && bodyAllowed(init.bodyTypes, headers['content-type'])
                && !(init.bodyFilter && !init.bodyFilter(status, headers));
            if (!readBody) {
                res.destroy();
                if (!done) {
                    done = true;
                    resolve({ status, headers, body: Buffer.alloc(0), skipped: true });
                }
                return;
            }
            const chunks = [];
            let size = 0;
            res.on('data', (c) => {
                size += c.length;
                if (size > bodyCap) {
                    if (init.truncate) {
                        chunks.push(c.subarray(0, c.length - (size - bodyCap)));
                        res.destroy();
                        if (!done) {
                            done = true;
                            resolve({ status, headers, body: Buffer.concat(chunks), truncated: true });
                        }
                    } else {
                        res.destroy();
                        fail(new FetchError('response too large'));
                    }
                    return;
                }
                chunks.push(c);
            });
            res.on('end', () => {
                if (!done) {
                    done = true;
                    resolve({ status, headers, body: Buffer.concat(chunks) });
                }
            });
            res.on('error', () => fail(new FetchError('request failed')));
            res.on('close', () => {
                if (!done) {
                    done = true;
                    resolve({ status, headers, body: Buffer.concat(chunks), truncated: true });
                }
            });
        });
        const timer = setTimeout(() => {
            req.destroy();
            fail(new FetchError('timed out'));
        }, remaining);
        if (typeof timer.unref === 'function') timer.unref();
        req.on('timeout', () => {
            req.destroy();
            fail(new FetchError('timed out'));
        });
        req.on('error', () => {
            clearTimeout(timer);
            fail(new FetchError('request failed'));
        });
        if (init.body !== undefined) {
            if (typeof req.setHeader === 'function') {
                req.setHeader('Content-Length', Buffer.byteLength(init.body));
            }
            req.write(init.body);
        }
        req.end();
    });
}

/**
 * Guarded fetch. Returns a Response-like { ok, status, url, headers.get, text(), json() }.
 * Throws SsrfBlockedError (blocked address/scheme/credentials) or FetchError.
 * init: method, headers, body, maxBytes, truncate, bodyTypes (content-type prefixes
 * whose body is read; others return an empty body), bodyFilter(status, headers).
 * deps: lookup, request, env, now (all default to the real node ones).
 */
async function safeFetch(urlStr, init = {}, deps = {}) {
    const lookup = deps.lookup || ((h, o) => dns.promises.lookup(h, o));
    const request = deps.request || defaultTransport;
    const env = deps.env;
    const bodyCap = Math.min(init.maxBytes || MAX_BODY_BYTES, MAX_BODY_BYTES);
    const deadline = (deps.now ? deps.now() : Date.now()) + TOTAL_TIMEOUT_MS;
    let current = urlStr;
    let method = init.method;
    let body = init.body;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const u = parseGuardedUrl(current);
        const vetted = await vetHost(u, { lookup, env });
        const r = await once(u, { ...init, method, body }, vetted, { request, deadline, bodyCap });
        const location = r.headers && r.headers.location;
        if (r.status >= 300 && r.status < 400 && location) {
            if (hop === MAX_REDIRECTS) {
                throw new FetchError('too many redirects');
            }
            try {
                current = new URL(location, u).toString();
            } catch {
                throw new FetchError('invalid redirect target');
            }
            if (r.status !== 307 && r.status !== 308) {
                method = 'GET';
                body = undefined;
            }
            continue;
        }
        const text = () => Promise.resolve(r.body.toString('utf8'));
        return {
            ok: r.status >= 200 && r.status < 300,
            status: r.status,
            url: u.toString(),
            headers: { get: (n) => (r.headers[String(n).toLowerCase()] ?? null) },
            truncated: Boolean(r.truncated),
            skipped: Boolean(r.skipped),
            bytes: r.body,
            text,
            json: async () => JSON.parse(r.body.toString('utf8')),
        };
    }
    throw new FetchError('too many redirects');
}

module.exports = {
    safeFetch,
    isBlockedAddress,
    parseGuardedUrl,
    SsrfBlockedError,
    FetchError,
    BROWSER_UA,
    MAX_REDIRECTS,
    MAX_BODY_BYTES,
};
