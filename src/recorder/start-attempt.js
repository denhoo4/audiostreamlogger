/**
 * Per-attempt source handling shared by the audio and video recording branches:
 * resolve the source URL (up to 3 tries 10 s apart), persist the resolver state,
 * apply the 1/2/5/10 minute start backoff and keep the consecutive-failure
 * counter that the api notifier turns into a Telegram alert after 3 failures.
 *
 * The resolved URL may be tokenised: it is returned to the caller for ffmpeg and
 * is never logged, stored or put in an error text.
 */
const { createStartBackoff, VIDEO_HEALTHY_RUN_MS } = require('./backoff-helpers');
const state = require('./resolvers/state');

const RESOLVE_TRIES = 3;
const RESOLVE_RETRY_MS = 10 * 1000;

// Strip anything URL-shaped from a message before it reaches a log or the DB.
function redact(text) {
    return String(text).replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>');
}
// Short, URL-free reason: the resolver's own fixed messages, else a generic one.
function reasonOf(err) {
    if (err && err.name === 'ResolveError') {
        return redact(err.message).slice(0, 200);
    }
    return 'request failed';
}

function createAttemptTracker({
    resolveStreamUrl,
    saveState = () => {},
    log,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    now = Date.now,
    tries = RESOLVE_TRIES,
    retryMs = RESOLVE_RETRY_MS,
}) {
    const backoff = createStartBackoff({ now });
    const states = new Map(); // folder -> latest resolver state object
    const saved = new Map(); // folder -> JSON last handed to saveState
    const errors = new Map(); // folder -> last resolve error text

    const current = (item) => {
        const own = states.get(item.folder);
        return own !== undefined ? own : state.parseState(item.resolver_state);
    };
    function persist(item, next) {
        const text = next ? JSON.stringify(next) : null;
        states.set(item.folder, next);
        const before = saved.has(item.folder) ? saved.get(item.folder) : (item.resolver_state ? JSON.stringify(state.parseState(item.resolver_state)) : null);
        if (text !== before) {
            saved.set(item.folder, text);
            try {
                saveState(item.folder, next);
            } catch (err) {
                log.error(`recorder: saving resolver state for ${item.folder} failed: ${redact(err && err.message)}`);
            }
        }
    }
    // Failure count that belongs to the item's current URL (state of an old URL is ignored).
    const persistedFailures = (item) => {
        const s = state.stateFor(current(item), { url: item.url, kind: item.kind });
        return s ? s.failures || 0 : 0;
    };

    /** Resolve the source URL for one attempt. Returns the URL, or null after the last try. */
    async function resolve(item, isActive = () => true) {
        errors.delete(item.folder);
        for (let i = 0; i < tries; i++) {
            if (!isActive()) {
                return null;
            }
            try {
                const res = await resolveStreamUrl({ ...item, resolver_state: current(item) });
                if (res && typeof res.url === 'string' && res.url) {
                    if (res.state) {
                        persist(item, res.state);
                    }
                    return res.url;
                }
                errors.set(item.folder, 'resolver returned no URL');
                log.error(`recorder: resolver for ${item.name} (folder ${item.folder}) returned no URL (try ${i + 1}/${tries}).`);
            } catch (err) {
                errors.set(item.folder, reasonOf(err));
                log.error(`recorder: resolving ${item.name} (folder ${item.folder}) failed (try ${i + 1}/${tries}): ${redact(err && err.message)}`);
            }
            if (i < tries - 1) {
                await sleep(retryMs);
            }
        }
        return null;
    }

    /** One failed attempt (resolve failure, probe failure, spawn error, non-clean exit). */
    function failed(item, runMs, reason) {
        const { failures, delayMs } = backoff.noteFailure(item.folder, runMs, persistedFailures(item));
        const cur = current(item);
        if (failures === 0) {
            const healthy = state.withHealthy(cur);
            if (healthy) persist(item, healthy);
        } else {
            const key = { url: item.url, kind: item.kind };
            const base = state.stateFor(cur, key) || { v: state.STATE_VERSION, src: state.srcKey(item.url, item.kind) };
            // The cached stable URL is dropped: the next attempt resolves again.
            const { tokenlessUrl, ...rest } = base;
            persist(item, {
                ...rest,
                failures,
                lastFailureAt: new Date(now()).toISOString(),
                lastError: redact(reason || errors.get(item.folder) || 'recording failed').slice(0, 200),
            });
            log.error(`recorder: stream folder ${item.folder} failed to start ${failures}x in a row; next attempt in ${Math.round(delayMs / 1000)}s.`);
        }
        return { failures, delayMs };
    }

    /** A clean end. Runs of at least a minute also reset the persisted failure counter. */
    function clean(item, runMs) {
        backoff.noteClean(item.folder);
        if (Number.isFinite(runMs) && runMs >= VIDEO_HEALTHY_RUN_MS) {
            const healthy = state.withHealthy(current(item));
            if (healthy) persist(item, healthy);
        }
    }

    // A folder switching between audio and video starts with a clean backoff.
    const kinds = new Map();
    function noteKind(item) {
        const prev = kinds.get(item.folder);
        kinds.set(item.folder, item.kind);
        if (prev && prev !== item.kind) {
            backoff.forget(item.folder);
        }
    }

    return {
        backoff,
        noteKind,
        resolve,
        failed,
        clean,
        blocked: (folder) => backoff.blocked(folder),
        forget: (folder) => { backoff.forget(folder); states.delete(folder); saved.delete(folder); errors.delete(folder); kinds.delete(folder); },
    };
}

module.exports = { createAttemptTracker, redact, reasonOf, RESOLVE_TRIES, RESOLVE_RETRY_MS };
