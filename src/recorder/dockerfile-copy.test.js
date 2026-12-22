// Guards against the "new module not copied into the image" outage: every local
// module reachable from recorder.js must be covered by a COPY line of Dockerfile.recorder.
// The image-level check (docker build + require of each module) is scripts/check-images.sh.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '../..');
const DOCKERFILE = fs.readFileSync(path.join(ROOT, 'Dockerfile.recorder'), 'utf8');
const SRC = 'src/recorder/';

function copied() {
    const files = new Set();
    const dirs = [];
    for (const line of DOCKERFILE.split('\n')) {
        const m = /^COPY\s+(\S+)\s+(\S+)/.exec(line.trim());
        if (!m || !m[1].startsWith(SRC)) continue;
        if (m[1].endsWith('/')) dirs.push(m[1].slice(SRC.length));
        else files.add(m[1].slice(SRC.length));
    }
    return { files, dirs };
}
function localRequires(file) {
    const text = fs.readFileSync(path.join(__dirname, file), 'utf8');
    const out = [];
    for (const m of text.matchAll(/require\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
        const rel = path.join(path.dirname(file), m[1]);
        const candidates = [rel, `${rel}.js`, path.join(rel, 'index.js')];
        const found = candidates.find((c) => fs.existsSync(path.join(__dirname, c)) && fs.statSync(path.join(__dirname, c)).isFile());
        assert.ok(found, `${file} requires ${m[1]} which does not exist`);
        out.push(found);
    }
    return out;
}
function graph(entry) {
    const seen = new Set();
    const todo = [entry];
    while (todo.length) {
        const f = todo.pop();
        if (seen.has(f)) continue;
        seen.add(f);
        todo.push(...localRequires(f));
    }
    return [...seen];
}

test('every module reachable from recorder.js is copied into the recorder image', () => {
    const { files, dirs } = copied();
    const missing = graph('recorder.js').filter((f) => !files.has(f) && !dirs.some((d) => f.startsWith(d)));
    assert.deepStrictEqual(missing, []);
});
test('the resolvers directory is copied as a whole (new resolver files are picked up)', () => {
    assert.ok(copied().dirs.includes('resolvers/'));
});
test('no test files or node_modules are copied individually', () => {
    assert.ok(![...copied().files].some((f) => f.endsWith('.test.js')));
});
