/**
 * Boots the real api app (createApp) over a temp DB on an ephemeral port, with
 * a tiny cookie-aware fetch wrapper. Shared by the auth route tests.
 */
const { createTempDb, stubDbModule } = require('./temp-db');
const { seedAdmin } = require('../../db/seed');

async function bootApp({ clock, env = {}, fetchImpl } = {}) {
    const t = createTempDb('asl-authapp-');
    stubDbModule(t.db);
    await seedAdmin(t.db, 'test-password');
    const { createApp } = require('../../app');
    const app = createApp({ db: t.db, sessionSecret: 'test-secret', clock, env, fetchImpl });
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${server.address().port}`;

    /** fetch with an explicit cookie string; returns {res, body, setCookie}. */
    async function req(path, { method = 'GET', headers = {}, json, body, cookie, origin = base } = {}) {
        const h = { ...headers };
        if (cookie) h.Cookie = cookie;
        if (origin && method !== 'GET' && !('Origin' in h)) h.Origin = origin;
        let payload = body;
        if (json !== undefined) {
            h['Content-Type'] = 'application/json';
            payload = JSON.stringify(json);
        }
        const res = await fetch(`${base}${path}`, { method, headers: h, body: payload, redirect: 'manual' });
        const text = await res.text();
        let parsed = null;
        try {
            parsed = text ? JSON.parse(text) : null;
        } catch {
            parsed = text;
        }
        return { res, status: res.status, body: parsed, setCookie: res.headers.getSetCookie() };
    }

    const cookieOf = (setCookie, name) => {
        const line = setCookie.find((c) => c.startsWith(`${name}=`));
        return line ? line.split(';')[0] : null;
    };

    async function adminLogin() {
        const r = await req('/auth/login', { method: 'POST', json: { username: 'admin', password: 'test-password' } });
        return cookieOf(r.setCookie, 'connect.sid');
    }

    async function close() {
        await new Promise((r) => server.close(r));
        t.cleanup();
    }
    return { app, t, base, req, cookieOf, adminLogin, close, db: t.db };
}

module.exports = { bootApp };
