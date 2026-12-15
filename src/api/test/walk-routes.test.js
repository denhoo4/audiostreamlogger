const { test } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { createMounter } = require('../lib/mounter');
const { walkApp } = require('./helpers/walk-routes');

function toy() {
    const app = express();
    const m = createMounter(app);
    return { app, ...m };
}

test('finds routes with their recorded prefixes, incl. root mounts', () => {
    const { app, mount, use } = toy();
    const r = express.Router();
    r.get('/a', () => {});
    r.post('/b/:id', () => {});
    r.get('/', () => {});
    const root = express.Router();
    root.get('/healthz', () => {});
    use((q, s, n) => n());
    mount('/api/x', (q, s, n) => n(), r);
    mount('/', root);
    assert.deepStrictEqual(
        [...walkApp(app)].sort(),
        ['GET /api/x', 'GET /api/x/a', 'GET /healthz', 'POST /api/x/b/:id'].sort()
    );
});

test('plain-middleware mounts become ALL <prefix>/** entries', () => {
    const { app, mount } = toy();
    mount('/api/docs', (q, s, n) => n(), (q, s, n) => n());
    assert.deepStrictEqual([...walkApp(app)], ['ALL /api/docs/**']);
});

test('a raw app.get / app.use fails the walker', () => {
    const { app, mount } = toy();
    mount('/x', express.Router());
    app.get('/sneaky', () => {});
    assert.throws(() => walkApp(app), /raw app\.use/);
    const t2 = toy();
    t2.app.use('/y', (q, s, n) => n());
    assert.throws(() => walkApp(t2.app), /raw app\.use/);
});

test('throws on an unrecognised layer inside a router', () => {
    const { app, mount } = toy();
    const r = express.Router();
    r.use((q, s, n) => n());
    mount('/x', r);
    assert.throws(() => walkApp(app), /unrecognised layer/);
});

test('throws when the app was not assembled with the recorder', () => {
    assert.throws(() => walkApp(express()), /createMounter/);
});
