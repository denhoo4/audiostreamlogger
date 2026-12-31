/**
 * Authoritative classification of every route of the api app (design §2).
 * test/route-classification.test.js walks the assembled app and requires this
 * manifest to match it exactly, so a new route cannot ship unclassified.
 *
 *   public   no session needed
 *   user     frontend-user session when `auth_require_login` is on (requireUser)
 *   admin    admin session (requireAuth), unchanged
 *   session  always needs a frontend-user session, even when the switch is off
 *   internal only nginx on the docker network may call it
 *
 * nginx-only rows (SPA, /audio/**) live in the nginx conf and the e2e script.
 */
module.exports = {
    'GET /healthz': 'public',
    'GET /internal/auth/check': 'internal',

    // frontend-user auth
    'GET /auth/app/config': 'public',
    'GET /auth/app/me': 'public',
    'POST /auth/app/login': 'public',
    'POST /auth/app/logout': 'public',
    'POST /auth/app/change-password': 'session',
    'GET /auth/app/oidc/:provider/start': 'public',
    'GET /auth/app/oidc/:provider/callback': 'public',

    // admin login endpoints (unchanged)
    'POST /auth/login': 'public',
    'POST /auth/logout': 'public',
    'GET /auth/me': 'public',
    'POST /auth/change-password': 'admin',

    // player data (behind the wall when the switch is on)
    'GET /api/settings': 'user',
    'GET /api/settings2': 'user',
    'GET /api/video/hour': 'user',
    'POST /util/selection-export': 'user',

    'GET /api/app-config/public': 'public',
    'GET /api/branding/favicon': 'public',
    'POST /api/branding/favicon': 'admin',

    'PUT /api/app-config/default-stream': 'admin',
    'PUT /api/app-config/country-order': 'admin',
    'PUT /api/app-config/title': 'admin',
    'GET /api/worker/status': 'admin',
    'GET /api/streams': 'admin',
    'GET /api/streams/:id/deletion-impact': 'admin',
    'POST /api/streams': 'admin',
    'POST /api/streams/test-url': 'admin',
    'PUT /api/streams/reorder': 'admin',
    'PUT /api/streams/:id': 'admin',
    'DELETE /api/streams/:id': 'admin',

    'GET /api/jobs': 'admin',
    'POST /api/jobs': 'admin',
    'GET /api/jobs/schedules': 'admin',
    'PUT /api/jobs/schedules/:type': 'admin',
    'GET /api/jobs/config/log_retention': 'admin',
    'PUT /api/jobs/config/log_retention': 'admin',
    'GET /api/jobs/stream': 'admin',
    'GET /api/analysis/summary': 'admin',
    'GET /api/analysis/gaps': 'admin',
    'GET /api/analysis/stream-health': 'admin',
    'GET /api/analysis/storage-estimate': 'admin',
    'GET /api/notifications': 'admin',
    'PUT /api/notifications/rules': 'admin',
    'PUT /api/notifications/channels/:id': 'admin',
    'POST /api/notifications/channels/:id/test': 'admin',

    'GET /api/admin/auth/settings': 'admin',
    'PUT /api/admin/auth/settings': 'admin',
    'GET /api/admin/auth/users': 'admin',
    'POST /api/admin/auth/users': 'admin',
    'PATCH /api/admin/auth/users/:id': 'admin',
    'POST /api/admin/auth/users/:id/approve': 'admin',
    'POST /api/admin/auth/users/:id/block': 'admin',
    'PUT /api/admin/auth/users/:id/password': 'admin',
    'DELETE /api/admin/auth/users/:id/password': 'admin',
    'DELETE /api/admin/auth/users/:id/identities/:identityId': 'admin',
    'DELETE /api/admin/auth/users/:id': 'admin',

    'GET /api/backup/export': 'admin',
    'GET /api/backup/db': 'admin',
    'POST /api/backup/import': 'admin',

    'GET /api/docs.json': 'admin',
    'ALL /api/docs/**': 'admin',
};
