// reap-removed.js (recorder)
// A stream deleted in the api disappears from the streams table. The recorder
// stops the ffmpeg of any running/tail entry whose folder is no longer listed.
// running/tails are keyed by the stream's own folder (the video folder for
// video streams; derived audio rows are not in the list and not keyed).

function findRemovedFolders(running, tails, streams) {
  const known = new Set(streams.map((s) => s.folder));
  const removed = new Set();
  for (const folder of running.keys()) {
    if (!known.has(folder)) removed.add(folder);
  }
  for (const folder of tails.keys()) {
    if (!known.has(folder)) removed.add(folder);
  }
  return [...removed];
}

// Stops every entry of a removed stream. Deleting the map entries makes the
// `running.get(folder) !== entry` bail-outs fire for starts still awaiting a
// probe/resolve; intentionalStop blocks every restart in onExit.
// Returns the reaped folders.
function reapRemoved({ running, tails, streams, killStale, log, forgetVideo = () => {} }) {
  const folders = findRemovedFolders(running, tails, streams);
  for (const folder of folders) {
    for (const map of [running, tails]) {
      const entry = map.get(folder);
      if (!entry) continue;
      entry.intentionalStop = true;
      map.delete(folder);
      if (entry.command) killStale(entry.command);
    }
    forgetVideo(folder);
    log.info(`recorder: stream folder ${folder} was removed; stopped its recording.`);
  }
  return folders;
}

module.exports = { findRemovedFolders, reapRemoved };
