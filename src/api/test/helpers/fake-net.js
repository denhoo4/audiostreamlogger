/** Fake DNS + HTTP transport for resolver tests (no sockets). */
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

/** lookup that answers from a table: host -> [addresses] or [[...first answer],[...second answer]] sequence. */
function fakeLookup(table, log = []) {
    const counters = {};
    return async (host) => {
        log.push(host);
        const entry = table[host];
        if (!entry) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
        let addrs = entry;
        if (Array.isArray(entry[0])) {
            const n = counters[host] || 0;
            counters[host] = n + 1;
            addrs = entry[Math.min(n, entry.length - 1)];
        }
        return addrs.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    };
}

/**
 * Transport: routes maps "METHOD url" or "url" -> { status, headers, body } | fn(options,url) -> same.
 * Records { url, options, connectedTo } where connectedTo is what options.lookup answers.
 */
function fakeTransport(routes, calls = []) {
    return (u, options, cb) => {
        const req = new EventEmitter();
        req.write = () => {};
        req.setHeader = () => {};
        req.destroy = () => {};
        req.end = () => {
            let connectedTo = null;
            options.lookup(u.hostname, {}, (_e, address) => { connectedTo = address; });
            const key = u.toString();
            const route = routes[`${options.method} ${key}`] || routes[key];
            calls.push({ url: key, options, connectedTo });
            if (!route) {
                setImmediate(() => req.emit('error', new Error('no route')));
                return;
            }
            const r = typeof route === 'function' ? route(options, u) : route;
            const body = r.body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(r.body) ? r.body : Buffer.from(String(r.body));
            const res = Readable.from(body.length ? [body] : []);
            res.statusCode = r.status || 200;
            res.headers = r.headers || {};
            setImmediate(() => cb(res));
        };
        return req;
    };
}
module.exports = { fakeLookup, fakeTransport };

/**
 * Response-like fetch for the resolver chain. routes: url -> {status, type, body, headers} | fn(init) -> same | Error to throw.
 * Honors bodyTypes (non-matching types come back skipped with an empty body) and Range/maxBytes.
 */
function fakeFetch(routes, calls = []) {
    return async (url, init = {}) => {
        calls.push({ url, init });
        let r = routes[url];
        if (typeof r === 'function') r = r(init, url);
        if (!r) throw Object.assign(new Error('no route'), { name: 'FetchError' });
        if (r instanceof Error) throw r;
        const type = r.type || 'text/html';
        const headers = { 'content-type': type, ...(r.headers || {}) };
        const status = r.status || 200;
        let skip = false;
        if (init.bodyTypes) {
            skip = !init.bodyTypes.some((x) => (x.endsWith('/') ? type.startsWith(x) : type === x));
        }
        if (init.bodyFilter && !init.bodyFilter(status, headers)) skip = true;
        let bytes = skip ? Buffer.alloc(0) : Buffer.from(r.body === undefined ? '' : String(r.body));
        if (init.maxBytes && bytes.length > init.maxBytes) bytes = bytes.subarray(0, init.maxBytes);
        return {
            ok: status >= 200 && status < 300,
            status,
            url: r.finalUrl || url,
            skipped: skip,
            bytes,
            headers: { get: (n) => headers[String(n).toLowerCase()] ?? null },
            text: async () => bytes.toString('utf8'),
            json: async () => JSON.parse(bytes.toString('utf8')),
        };
    };
}
module.exports.fakeFetch = fakeFetch;
