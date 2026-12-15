/**
 * Admin management of frontend-user login (design §6.3), mounted at
 * /api/admin/auth. Every route is admin-only (requireAuth, unchanged) and every
 * state-changing route also passes the Origin guard. Responses are built by
 * whitelist mappers: no secret, password hash or token ever leaves this file.
 */
const express = require('express');
const log = require('../lib/log');
const { requireAuth } = require('../auth/middleware');
const { AuthConfigError } = require('../services/auth-config');

const mapStatus = {
    duplicate: 409,
    not_found: 404,
};

/** Public projection of a user row (never password_hash). */
function toUserDto(u) {
    const identities = (u.identities || []).map((i) => ({
        id: i.id,
        provider: i.provider,
        tid: i.tid,
        created_at: i.created_at,
    }));
    const methods = [];
    if (u.password_hash) {
        methods.push('local');
    }
    for (const i of identities) {
        if (!methods.includes(i.provider)) {
            methods.push(i.provider);
        }
    }
    return {
        id: u.id,
        email: u.email,
        name: u.name,
        status: u.status,
        source: u.source,
        methods,
        identities,
        hasPassword: !!u.password_hash,
        created_at: u.created_at,
        last_login_at: u.last_login_at,
    };
}

function createAdminAuthRouter({ authConfig, users, limiter, userMw }) {
    const router = express.Router();
    const guard = [requireAuth, userMw.originGuard];

    const settingsDto = () => {
        const counts = users.counts();
        return {
            ...authConfig.getSettingsView(),
            counts: {
                ...counts,
                pendingCap: users.pendingCap,
                pendingFull: counts.pending >= users.pendingCap,
            },
        };
    };

    const fail = (res, err) => {
        if (err instanceof AuthConfigError) {
            return res.status(400).json({ error: err.error, field: err.field });
        }
        if (err && err.name === 'UserError') {
            const status = mapStatus[err.code] || 400;
            const field = /email/.test(err.code) ? 'email' : /password/.test(err.code) ? 'password' : undefined;
            return res.status(status).json(field ? { error: err.code, field } : { error: err.code });
        }
        // Never include err.message: it could be derived from user input.
        log.error('auth: admin api error:', err && err.name);
        return res.status(500).json({ error: 'internal error' });
    };

    const parseId = (req, res, raw = req.params.id) => {
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 1) {
            res.status(400).json({ error: 'invalid id', field: 'id' });
            return null;
        }
        return n;
    };

    router.get('/settings', requireAuth, (req, res) => {
        try {
            res.set('Cache-Control', 'no-store');
            res.json(settingsDto());
        } catch (err) {
            fail(res, err);
        }
    });

    router.put('/settings', ...guard, (req, res) => {
        try {
            authConfig.update(req.body);
            log.info(
                `auth: settings updated by admin (fields: ${Object.keys(req.body || {}).join(',')})`
            );
            res.set('Cache-Control', 'no-store');
            res.json(settingsDto());
        } catch (err) {
            fail(res, err);
        }
    });

    router.get('/users', requireAuth, (req, res) => {
        try {
            res.set('Cache-Control', 'no-store');
            res.json(users.listUsers().map(toUserDto));
        } catch (err) {
            fail(res, err);
        }
    });

    router.post('/users', ...guard, async (req, res) => {
        const { email, name, password } = req.body || {};
        if (typeof email !== 'string' || (name !== undefined && typeof name !== 'string') ||
            (password !== undefined && typeof password !== 'string')) {
            return res.status(400).json({ error: 'invalid_request' });
        }
        try {
            const u = await users.addUser({ email, name, password });
            log.info(`auth: admin added user userId=${u.id}`);
            return res.status(201).json(toUserDto(u));
        } catch (err) {
            return fail(res, err);
        }
    });

    router.patch('/users/:id', ...guard, (req, res) => {
        const id = parseId(req, res);
        if (!id) return undefined;
        const { name, email } = req.body || {};
        if ((name !== undefined && typeof name !== 'string') || (email !== undefined && typeof email !== 'string')) {
            return res.status(400).json({ error: 'invalid_request' });
        }
        try {
            return res.json(toUserDto(users.updateUser(id, { name, email })));
        } catch (err) {
            return fail(res, err);
        }
    });

    router.post('/users/:id/approve', ...guard, (req, res) => {
        const id = parseId(req, res);
        if (!id) return undefined;
        try {
            const u = users.approve(id);
            log.info(`auth: admin approved userId=${id}`);
            return res.json(toUserDto(u));
        } catch (err) {
            return fail(res, err);
        }
    });

    router.post('/users/:id/block', ...guard, (req, res) => {
        const id = parseId(req, res);
        if (!id) return undefined;
        try {
            const u = users.block(id);
            log.info(`auth: admin blocked userId=${id}`);
            return res.json(toUserDto(u));
        } catch (err) {
            return fail(res, err);
        }
    });

    router.put('/users/:id/password', ...guard, async (req, res) => {
        const id = parseId(req, res);
        if (!id) return undefined;
        const { password } = req.body || {};
        if (typeof password !== 'string') {
            return res.status(400).json({ error: 'password_invalid', field: 'password' });
        }
        try {
            const email = await users.setPassword(id, password);
            limiter.clearEmail(email);
            log.info(`auth: admin set password userId=${id}`);
            return res.status(204).end();
        } catch (err) {
            return fail(res, err);
        }
    });

    router.delete('/users/:id/password', ...guard, (req, res) => {
        const id = parseId(req, res);
        if (!id) return undefined;
        try {
            users.removePassword(id);
            return res.status(204).end();
        } catch (err) {
            return fail(res, err);
        }
    });

    router.delete('/users/:id/identities/:identityId', ...guard, (req, res) => {
        const id = parseId(req, res);
        const identityId = id ? parseId(req, res, req.params.identityId) : null;
        if (!id || !identityId) return undefined;
        try {
            users.unlinkIdentity(id, identityId);
            return res.status(204).end();
        } catch (err) {
            return fail(res, err);
        }
    });

    router.delete('/users/:id', ...guard, (req, res) => {
        const id = parseId(req, res);
        if (!id) return undefined;
        try {
            users.deleteUser(id);
            log.info(`auth: admin deleted userId=${id}`);
            return res.status(204).end();
        } catch (err) {
            return fail(res, err);
        }
    });

    return router;
}

module.exports = { createAdminAuthRouter, toUserDto };
