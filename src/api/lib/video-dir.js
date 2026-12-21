/**
 * The video base-dir expression used by every video-folder fs op (delete /
 * rename / serve). Same pattern as lib/audio-dir.js: the recorder/worker use
 * `process.env.VIDEO_DIR || '/usr/src/app/video'`, so recordings.file_path
 * values built by them match what the api computes. Read lazily so a test that
 * sets process.env.VIDEO_DIR before calling is honoured.
 */
function videoBaseDir() {
    return process.env.VIDEO_DIR || '/usr/src/app/video';
}
module.exports = { videoBaseDir };
