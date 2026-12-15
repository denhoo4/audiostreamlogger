/**
 * Provider claim policies (design §5.4 / §5.5). Pure functions over a VERIFIED
 * id_token payload: signature, issuer, audience, expiry and nonce were already
 * checked by oidc.js. They decide whether the claims may identify a person and
 * return the identity to link or a rejection reason.
 *
 * Microsoft: the `email`/`preferred_username` claims of an arbitrary Entra
 * tenant are attacker-controlled (the nOAuth class of bugs), so only personal
 * accounts and explicitly allowed tenants are accepted, and an identity that is
 * already linked is matched by (tenant, subject), never by email.
 */
const { emailDomain, normalizeEmail } = require('./email');

const MS_CONSUMER_TID = '9188040d-6c67-4c5b-b112-36a304b66dad';
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// eslint-disable-next-line no-control-regex
const CTRL = /[\u0000-\u001f\u007f]/g;
function cleanName(v) {
    return typeof v === 'string' ? v.replace(CTRL, '').trim().slice(0, 100) || null : null;
}

function reject(reason) {
    return { ok: false, reason };
}

/** Google: email must be present and verified (boolean true or string 'true'). */
function googlePolicy(payload) {
    if (typeof payload.sub !== 'string' || !payload.sub) {
        return reject('no_subject');
    }
    if (payload.email_verified !== true && payload.email_verified !== 'true') {
        return reject('email_not_verified');
    }
    if (!normalizeEmail(payload.email)) {
        return reject('no_email');
    }
    return {
        ok: true,
        identity: {
            provider: 'google',
            tid: '',
            subject: payload.sub,
            email: payload.email,
            name: cleanName(payload.name),
        },
    };
}

/**
 * @param {object} payload verified id_token claims
 * @param {{tenant: string, allowedTenantIds: string[], allowedDomains: string[]}} cfg
 */
function microsoftPolicy(payload, cfg) {
    const tid = typeof payload.tid === 'string' ? payload.tid.toLowerCase() : '';
    if (!GUID_RE.test(tid) || typeof payload.sub !== 'string' || !payload.sub) {
        return reject('bad_tenant_or_subject');
    }
    const consumer = tid === MS_CONSUMER_TID;
    const setting = (cfg.tenant || 'common').toLowerCase();
    if (setting === 'consumers' && !consumer) return reject('tenant_not_permitted');
    if (setting === 'organizations' && consumer) return reject('tenant_not_permitted');
    if (GUID_RE.test(setting) && setting !== tid) return reject('tenant_not_permitted');

    const email = typeof payload.email === 'string' ? payload.email : '';
    const norm = normalizeEmail(email);
    const identity = {
        provider: 'microsoft',
        tid,
        subject: payload.sub,
        email,
        name: cleanName(payload.name),
    };

    if (consumer) {
        // Microsoft-issued mailbox. preferred_username alone is never accepted.
        return norm ? { ok: true, identity } : reject('no_email');
    }
    // Work/school account: only explicitly allowed tenants. A rejected tenant
    // must not create any row (so arbitrary tenants cannot flood the list).
    if (!(cfg.allowedTenantIds || []).includes(tid)) {
        return reject('tenant_not_allowed');
    }
    if (!norm) {
        return reject('no_email');
    }
    if (payload.xms_edov === false || payload.xms_edov === 'false' || payload.xms_edov === 0) {
        return reject('email_domain_not_verified');
    }
    const edov = payload.xms_edov === true || payload.xms_edov === 'true' || payload.xms_edov === 1;
    if (!edov && !(cfg.allowedDomains || []).includes(emailDomain(norm))) {
        return reject('email_domain_not_verified');
    }
    return { ok: true, identity };
}

module.exports = { googlePolicy, microsoftPolicy, MS_CONSUMER_TID, GUID_RE };
