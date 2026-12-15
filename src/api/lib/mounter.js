/**
 * Recording mount helpers. Express' router does not expose the prefix a router
 * was mounted under, so the route-classification test needs the assembly code
 * to say what it mounted. Every layer must be added through these helpers; the
 * test compares the record with `app.router.stack` so a raw `app.use/app.get`
 * (an unclassified route) fails the build.
 */
function createMounter(app) {
    const registry = { layers: 0, mounts: [] };
    app.locals.registry = registry;
    const flat = (handlers) => handlers.flat(Infinity);

    /** Global middleware (no prefix). */
    function use(...handlers) {
        const hs = flat(handlers);
        app.use(...hs);
        registry.layers += hs.length;
        registry.mounts.push({ prefix: null, handlers: hs });
    }

    /** Prefixed mount; routes inside a router are relative to `prefix`. */
    function mount(prefix, ...handlers) {
        const hs = flat(handlers);
        app.use(prefix, ...hs);
        registry.layers += hs.length;
        registry.mounts.push({ prefix, handlers: hs });
    }

    return { use, mount, registry };
}

module.exports = { createMounter };
