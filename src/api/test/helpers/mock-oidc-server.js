/**
 * CLI wrapper used by docker-compose.e2e.yml (service `mock-idp`):
 *   node test/helpers/mock-oidc-server.js --serve
 * (`node --test` loads every .js under test/, so without --serve this file
 * does nothing and exits.)
 * Listens on 0.0.0.0:9810 and advertises http://mock-idp:9810 so the api
 * container (which resolves the service name) and a host curl run with
 * --resolve mock-idp:9810:127.0.0.1 see the same URLs. Claims of the next token
 * are set with POST /__claims {"claims": {...}, "options": {...}}.
 * TEST ONLY: never ship this in a production stack.
 */
const { createMockIdp } = require('./mock-oidc');

if (process.argv.includes('--serve')) {
    createMockIdp({ port: 9810, host: '0.0.0.0', publicBase: 'http://mock-idp:9810' }).then((idp) => {
        console.log(`mock-idp listening on ${idp.port}, advertising ${idp.base()}`);
    });
}
