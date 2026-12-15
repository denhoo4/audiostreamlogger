/**
 * Docs mount: serves the Swagger UI and the raw OpenAPI spec, BOTH behind the
 * real requireAuth middleware (the api is admin-only — the docs must not be
 * publicly reachable). Effective paths once mounted in index.js:
 *   GET /api/docs       → Swagger UI (HTML + bundled assets)
 *   GET /api/docs.json  → the raw OpenAPI 3.0 document
 *
 * The UI is configured to load the spec from /api/docs.json so its "Try it out"
 * calls hit the same-origin authed path. Assets served by swagger-ui-express
 * sit under the mount path (/api/docs/*), which already falls under nginx's
 * `location /api/` proxy — no nginx change needed.
 */
const express = require('express');
const swaggerUi = require('swagger-ui-express');
const { requireAuth } = require('../auth/middleware');
const { buildOpenApiDocument } = require('./spec');

/**
 * Register the docs routes. `mount(prefix, ...handlers)` defaults to
 * `app.use`; createApp passes its recording helper so the route-classification
 * test can see exactly which prefixes the docs occupy.
 * @param {import('express').Express} app
 * @param {(prefix: string, ...handlers: any[]) => void} [mount]
 */
function mountDocs(app, mount = (prefix, ...h) => app.use(prefix, ...h)) {
    // Build once at mount time — the document is static for the process.
    const document = buildOpenApiDocument();
    // Raw spec (authed). Registered first; `/api/docs.json` is a different path
    // segment than `/api/docs`, so the UI mount below does not shadow it.
    const jsonRouter = express.Router();
    jsonRouter.get('/', (req, res) => {
        res.json(document);
    });
    mount('/api/docs.json', requireAuth, jsonRouter);
    // Swagger UI (authed). requireAuth gates every /api/docs* request, then the
    // swagger-ui-express serve+setup middleware renders the UI / assets.
    mount(
        '/api/docs',
        requireAuth,
        swaggerUi.serve,
        swaggerUi.setup(document, {
            swaggerOptions: { url: '/api/docs.json' },
        })
    );
}

module.exports = { mountDocs };
