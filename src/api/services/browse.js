/**
 * buildSettings2(db): the /settings2 browse-tree source.
 *
 * Reads streams from the DB (replacing the old settings.json read), scans
 * audio/<folder> per stream for recorded hours (reusing the ENOENT->{} handling
 * that lets a freshly deployed stack with no recordings yet still respond), then
 * folds the result into the nested browse tree via buildBrowseTree.
 *
 * NOTE: the leaking `test` field that the old inline handler attached to each
 * station is intentionally NOT reproduced here (design FR-6 / AC-11).
 */
const fs = require('fs');
const path = require('path');
const { buildBrowseTree } = require('../lib/settings-transform');
const { listStreams } = require('./streams');

const AUDIO_BASE_DIR = path.join(__dirname, '../audio');

/**
 * Scan a single stream folder for recorded hours, grouped
 * year -> month -> day -> [hours]. A folder that does not exist yet (the
 * recorder has not written its first file) yields {} rather than an error.
 */
async function folderContent(folderPath) {
    try {
        let files;
        try {
            files = await fs.promises.readdir(folderPath);
        } catch (err) {
            if (err.code === 'ENOENT') {
                return {};
            }
            throw err;
        }

        const dateMap = new Map();

        // Add a `YYYY-MM-DD-HH`-derived hour into the nested year/month/day map.
        const addHour = (year, month, day, hour) => {
            if (!dateMap.has(year)) {
                dateMap.set(year, new Map());
            }

            const yearMap = dateMap.get(year);

            if (!yearMap.has(month)) {
                yearMap.set(month, new Map());
            }

            const monthMap = yearMap.get(month);

            if (!monthMap.has(day)) {
                monthMap.set(day, new Set());
            }

            monthMap.get(day).add(hour);
        };

        files.forEach((file) => {
            const match = file.match(/(\d{4})-(\d{2})-(\d{2})-(\d{2})\.(?:mp3|opus|aac|flac)$/);
            if (match) {
                const [year, month, day, hour] = match.slice(1);
                addHour(year, month, day, hour);
            }
        });

        const result = {};

        for (const [year, yearMap] of dateMap) {
            result[year] = {};

            for (const [month, monthMap] of yearMap) {
                result[year][month] = {};

                for (const [day, daySet] of monthMap) {
                    result[year][month][day] = Array.from(daySet);
                }
            }
        }

        return result;
    } catch (err) {
        console.error(`Error reading folder: ${err}`);
        throw err;
    }
}

/** Merge two folderContent() results (year -> month -> day -> [hours]) into one. */
function mergeLogs(a, b) {
    const out = {};
    for (const src of [a, b]) {
        for (const [year, months] of Object.entries(src)) {
            for (const [month, days] of Object.entries(months)) {
                for (const [day, hours] of Object.entries(days)) {
                    out[year] = out[year] || {};
                    out[year][month] = out[year][month] || {};
                    const set = new Set([...(out[year][month][day] || []), ...hours]);
                    out[year][month][day] = Array.from(set);
                }
            }
        }
    }
    return out;
}

/**
 * Audio folders whose hours belong to a stream. A stream converted between audio
 * and video keeps one slug, so its history is spread over two audio folders: a
 * video stream lists its companion (<f>-audio) plus any older plain audio/<f>
 * hours; an audio stream lists audio/<f> plus the dormant companion's hours.
 */
function historyFolders(stream, derivedFolderOf) {
    const companion = derivedFolderOf.get(stream.id) || (stream.kind === 'video' ? `${stream.folder}-audio` : null);
    const folders = stream.kind === 'video' ? [companion, stream.folder] : [stream.folder, companion];
    return folders.filter(Boolean);
}

/**
 * Build the /settings2 response: DB streams + per-folder audio scan -> tree.
 */
async function buildSettings2() {
    const all = listStreams();
    const derivedFolderOf = new Map(
        all.filter((s) => s.derived_from != null).map((s) => [s.derived_from, s.folder])
    );
    // Derived audio streams are browsed through their parent stream.
    const streams = all.filter((s) => s.derived_from == null);
    const stations = await Promise.all(
        streams.map(async (stream) => {
            let logs = {};
            for (const scanFolder of historyFolders(stream, derivedFolderOf)) {
                logs = mergeLogs(logs, await folderContent(path.join(AUDIO_BASE_DIR, scanFolder)));
            }
            // Only the fields buildBrowseTree needs; no leaking `test` field.
            return { name: stream.name, logs };
        })
    );

    return buildBrowseTree(stations);
}

module.exports = { buildSettings2, folderContent, mergeLogs, historyFolders };
