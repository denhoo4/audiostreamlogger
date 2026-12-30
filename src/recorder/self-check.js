// What a new recorder checks before it takes over from a running one: ffmpeg and
// ffprobe start, and the recordings directories are writable.
const fs = require('fs');
const { execFile } = require('child_process');
const { promisify } = require('util');

const run = promisify(execFile);

async function selfCheck(dirs, exec = run) {
    for (const command of ['ffmpeg', 'ffprobe']) {
        await exec(command, ['-version'], { timeout: 30 * 1000 });
    }
    for (const dir of dirs) {
        fs.accessSync(dir, fs.constants.W_OK);
    }
}

module.exports = { selfCheck };
