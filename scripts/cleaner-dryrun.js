// Read-only dry run of the worker cleaner. Runs INSIDE the worker image (see
// cleaner-dryrun.sh): the media roots and ./data are bind-mounted :ro, the DB
// is copied to /tmp first, and fs.unlinkSync is replaced by a recorder. The
// real handlers/cleaner.js decides what to remove; nothing is ever deleted.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const removed = new Set();
const realReaddir = fs.readdirSync;
const realStat = fs.statSync;
fs.unlinkSync = (p) => {
    removed.add(p);
};
// Hide "deleted" files so the cleaner's own "does the hour still have a file"
// check behaves as it would after a real run.
fs.readdirSync = (dir, opts) =>
    realReaddir(dir, opts).filter((e) => !removed.has(path.join(dir, typeof e === 'string' ? e : e.name)));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-dryrun-'));
const dataDir = process.env.DATA_DIR || '/usr/src/app/data';
for (const f of realReaddir(dataDir)) {
    if (/^app\.db(-wal|-shm)?$/.test(f)) fs.copyFileSync(path.join(dataDir, f), path.join(tmp, f));
}
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(path.join(tmp, 'app.db'));
const { runCleaner } = require('/usr/src/app/handlers/cleaner');

(async () => {
    const before = db.prepare('SELECT COUNT(*) AS n FROM recordings').get().n;
    const out = await runCleaner(db, { sleep: async () => {} });
    const after = db.prepare('SELECT COUNT(*) AS n FROM recordings').get().n;
    let bytes = 0;
    for (const p of removed) bytes += realStat(p).size;
    console.log(out.replaceAll('Deleting:', 'WOULD DELETE:'));
    console.log(`DRY RUN: ${removed.size} file(s), ${(bytes / 1e6).toFixed(1)} MB would be freed; recordings rows ${before} -> ${after} (on a copy). Nothing was deleted.`);
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
})();
