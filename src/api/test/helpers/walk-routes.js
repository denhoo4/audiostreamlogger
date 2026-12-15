/**
 * Enumerates every route of an app assembled with lib/mounter.js. Mount
 * prefixes come from the recorded mounts (router@2 cannot recover them). The
 * walker THROWS on anything it does not understand instead of skipping it.
 *
 * Keys: "METHOD /full/path" for routes, "ALL /prefix/**" for plain-middleware
 * mounts that serve content (e.g. Swagger UI assets).
 */
function joinPath(prefix, path) {
    const p = prefix === '/' ? '' : prefix;
    const r = path === '/' ? '' : path;
    return `${p}${r}` || '/';
}

function isRouter(h) {
    return typeof h === 'function' && Array.isArray(h.stack);
}

function walkApp(app) {
    const reg = app.locals && app.locals.registry;
    if (!reg) {
        throw new Error('walkApp: app was not assembled with createMounter');
    }
    const stackLen = app.router.stack.length;
    if (stackLen !== reg.layers) {
        throw new Error(
            `walkApp: app.router has ${stackLen} layers but only ${reg.layers} were mounted through the recorder (a raw app.use/app.get was used)`
        );
    }
    const keys = new Set();
    for (const { prefix, handlers } of reg.mounts) {
        if (prefix === null) {
            continue; // global middleware: serves no content of its own
        }
        const routers = handlers.filter(isRouter);
        if (routers.length === 0) {
            keys.add(`ALL ${joinPath(prefix, '/')}/**`.replace('//**', '/**'));
            continue;
        }
        for (const router of routers) {
            for (const layer of router.stack) {
                if (layer.route) {
                    if (typeof layer.route.path !== 'string') {
                        throw new Error('walkApp: unsupported route path shape');
                    }
                    const methods = Object.keys(layer.route.methods).filter((m) => layer.route.methods[m]);
                    if (methods.length === 0) {
                        throw new Error(`walkApp: route ${layer.route.path} has no methods`);
                    }
                    for (const m of methods) {
                        const name = m === '_all' ? 'ALL' : m.toUpperCase();
                        keys.add(`${name} ${joinPath(prefix, layer.route.path)}`);
                    }
                } else {
                    throw new Error(
                        `walkApp: unrecognised layer "${layer.name}" inside a router mounted at ${prefix}`
                    );
                }
            }
        }
    }
    return keys;
}

module.exports = { walkApp, joinPath };
