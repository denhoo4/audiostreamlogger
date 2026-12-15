/**
 * Frontend-user auth routes (design §2.2). F1 only ships the nginx
 * auth_request target as an always-allow stub; the real check arrives in F3.
 */
const express = require('express');
const router = express.Router();

// nginx auth_request target. Never reachable from outside: nginx has no public
// proxy for /internal/ (it answers 404 there).
router.get('/internal/auth/check', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.status(204).end();
});

module.exports = router;
