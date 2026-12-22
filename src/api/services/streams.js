/**
 * Stream CRUD service over the FEAT-001 db handle (node:sqlite DatabaseSync).
 *
 * The folder UNIQUE constraint is the backstop; createStream/updateStream
 * pre-check for a duplicate folder so the route can return a clean 409 instead
 * of a raw constraint error. A DuplicateFolderError is thrown for that case.
 */
const db = require('../db');

class DuplicateFolderError extends Error {
    constructor(message = 'folder already in use') {
        super(message);
        this.name = 'DuplicateFolderError';
    }
}

class ReorderMismatchError extends Error {
    constructor(message = 'order must list every stream exactly once') {
        super(message);
        this.name = 'ReorderMismatchError';
    }
}

// Behaviour-preserving mp3 default applied when a write omits the quality
// fields entirely (legacy client, pre-feature backup import) — design §7.
const DEFAULT_QUALITY = { codec: 'mp3', bitrate_kbps: 160, bit_depth: null };

/**
 * Resolve the three quality fields for a write. When ALL are undefined the mp3
 * default is applied so a field-less write persists a valid, behaviour-
 * preserving row (AC-12). When any field is supplied the caller's values are
 * used verbatim (the api validator has already proven the combination valid);
 * a null is persisted as NULL.
 */
function resolveQuality({ codec, bitrate_kbps, bit_depth }) {
    if (
        codec === undefined &&
        bitrate_kbps === undefined &&
        bit_depth === undefined
    ) {
        return { ...DEFAULT_QUALITY };
    }
    return {
        codec,
        bitrate_kbps: bitrate_kbps === undefined ? null : bitrate_kbps,
        bit_depth: bit_depth === undefined ? null : bit_depth,
    };
}

// Single column list for every streams SELECT (admin view incl. video fields).
const STREAM_COLUMNS =
    'id, country, name, folder, url, codec, bitrate_kbps, bit_depth, retention_hours, sort_order, kind, source_type, resolver_config, resolver_state, derived_from, video_container, probe_json, created_at, updated_at';
// Suffix of the derived audio stream's folder / name for a video stream.
const AUDIO_FOLDER_SUFFIX = '-audio';
const AUDIO_NAME_SUFFIX = ' (audio)';
function parseJson(text) {
    if (typeof text !== 'string' || text === '') {
        return null;
    }
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}
/** Turn the stored JSON text columns into objects (null when absent/invalid). */
function toStream(row) {
    if (!row) {
        return row;
    }
    return {
        ...row,
        resolver_config: parseJson(row.resolver_config),
        // Read-only: written by the recorder, never accepted from clients.
        resolver_state: parseJson(row.resolver_state),
        probe_json: parseJson(row.probe_json),
    };
}
const serializeConfig = (value) =>
    value === undefined || value === null ? null : JSON.stringify(value);
/** Folder of the derived audio stream that belongs to a video folder. */
function derivedAudioFolder(videoFolder) {
    return `${videoFolder}${AUDIO_FOLDER_SUFFIX}`;
}
/** List all streams with id + timestamps (admin view), ordered by sort_order. */
function listStreams() {
    return db
        .prepare(
            `SELECT ${STREAM_COLUMNS} FROM streams ORDER BY sort_order IS NULL, sort_order, id`
        )
        .all()
        .map(toStream);
}
/** Fetch a single stream by id, or undefined. */
function getStream(id) {
    return toStream(
        db.prepare(`SELECT ${STREAM_COLUMNS} FROM streams WHERE id = ?`).get(id)
    );
}
/** Fetch a single stream by its unique folder, or undefined (backup import). */
function getStreamByFolder(folder) {
    return toStream(
        db.prepare(`SELECT ${STREAM_COLUMNS} FROM streams WHERE folder = ?`).get(folder)
    );
}
/** The derived audio stream of a video stream id, or undefined. */
function getDerivedStream(videoId) {
    return toStream(
        db
            .prepare(`SELECT ${STREAM_COLUMNS} FROM streams WHERE derived_from = ?`)
            .get(videoId)
    );
}
const nextSortOrder =
    '(SELECT COALESCE(MAX(sort_order), 0) + 1 FROM streams)';
/**
 * Insert a new stream. Pre-checks for a duplicate folder and throws
 * DuplicateFolderError if one exists. Returns the created row. Quality fields
 * default to the behaviour-preserving mp3 encoding when omitted (design §7).
 *
 * kind='video' creates TWO rows in one transaction: the video stream and its
 * derived audio stream `<folder>-audio` (the audio track of the recording).
 * The video row keeps no encoding choices (codec 'aac' placeholder, NULL
 * bitrate); the returned row carries `derived: {id, folder}`.
 */
function createStream({
    country,
    name,
    folder,
    url,
    codec,
    bitrate_kbps,
    bit_depth,
    retention_hours,
    kind,
    source_type,
    resolver_config,
}) {
    const isVideo = kind === 'video';
    const audioFolder = derivedAudioFolder(folder);
    const clash = db
        .prepare('SELECT id FROM streams WHERE folder = ?')
        .get(folder);
    if (clash || (isVideo && db.prepare('SELECT id FROM streams WHERE folder = ?').get(audioFolder))) {
        throw new DuplicateFolderError();
    }
    if (!isVideo) {
        const quality = resolveQuality({ codec, bitrate_kbps, bit_depth });
        const result = db
            .prepare(
                `INSERT INTO streams (country, name, folder, url, codec, bitrate_kbps, bit_depth, retention_hours, sort_order)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${nextSortOrder})`
            )
            .run(
                country,
                name,
                folder,
                url,
                quality.codec,
                quality.bitrate_kbps,
                quality.bit_depth,
                retention_hours ?? null
            );
        return getStream(Number(result.lastInsertRowid));
    }
    db.exec('BEGIN');
    try {
        const videoResult = db
            .prepare(
                `INSERT INTO streams (country, name, folder, url, codec, bitrate_kbps, bit_depth, retention_hours, kind, source_type, resolver_config, sort_order)
                 VALUES (?, ?, ?, ?, 'aac', NULL, NULL, ?, 'video', ?, ?, ${nextSortOrder})`
            )
            .run(
                country,
                name,
                folder,
                url,
                retention_hours ?? null,
                source_type || 'hls',
                serializeConfig(resolver_config)
            );
        const videoId = Number(videoResult.lastInsertRowid);
        const derivedResult = db
            .prepare(
                `INSERT INTO streams (country, name, folder, url, codec, bitrate_kbps, bit_depth, retention_hours, kind, derived_from, sort_order)
                 VALUES (?, ?, ?, ?, 'aac', NULL, NULL, NULL, 'audio', ?, ${nextSortOrder})`
            )
            .run(country, `${name}${AUDIO_NAME_SUFFIX}`, audioFolder, url, videoId);
        db.exec('COMMIT');
        return {
            ...getStream(videoId),
            derived: { id: Number(derivedResult.lastInsertRowid), folder: audioFolder },
        };
    } catch (err) {
        db.exec('ROLLBACK');
        throw err;
    }
}
/**
 * Update an existing stream and bump updated_at. Returns the updated row, or
 * null if no row with that id exists. Throws DuplicateFolderError if the new
 * folder collides with a different row. Quality fields default to the mp3
 * encoding when omitted (design §7).
 *
 * A video stream never touches its quality columns; its derived audio stream
 * follows country/name/folder/url (the folder move on disk is done by
 * stream-lifecycle before this runs). The derived row is KEPT when a stream is
 * converted back to audio (dormant, not recorded) because its folder still holds
 * past audio hours; it keeps following the parent's name/folder/url.
 *
 * `kind` (optional): when it differs from the stored kind the stream is
 * converted in the same transaction (see convertStreamKind). The returned row
 * of a conversion carries `derived: {id, folder}` for audio->video.
 */
function updateStream(id, { country, name, folder, url, codec, bitrate_kbps, bit_depth, retention_hours, source_type, resolver_config, kind }) {
    const existing = getStream(id);
    if (!existing) {
        return null;
    }
    const clash = db
        .prepare('SELECT id FROM streams WHERE folder = ? AND id != ?')
        .get(folder, id);
    if (clash) {
        throw new DuplicateFolderError();
    }
    // undefined = keep the existing override; explicit null clears it.
    const retention = retention_hours === undefined ? existing.retention_hours : retention_hours;
    const targetKind = kind === undefined || kind === null ? existing.kind : kind;
    const derived = getDerivedStream(id);
    const audioFolder = derivedAudioFolder(folder);
    // The companion folder must be free (or already be this stream's companion)
    // whenever a companion exists or is about to be created.
    if (
        (derived || targetKind === 'video') &&
        db
            .prepare('SELECT id FROM streams WHERE folder = ? AND id != ?')
            .get(audioFolder, derived ? derived.id : -1)
    ) {
        throw new DuplicateFolderError(`folder ${audioFolder} already in use`);
    }
    const sourceType = source_type || existing.source_type;
    const config =
        resolver_config === undefined
            ? serializeConfig(existing.resolver_config)
            : serializeConfig(resolver_config);
    const syncDerived = () => {
        if (derived) {
            db.prepare(
                "UPDATE streams SET country = ?, name = ?, folder = ?, url = ?, updated_at = datetime('now') WHERE id = ?"
            ).run(country, `${name}${AUDIO_NAME_SUFFIX}`, audioFolder, url, derived.id);
        }
    };
    if (targetKind === 'video') {
        db.exec('BEGIN');
        try {
            // audio->video also resets the quality placeholders (like createStream).
            db.prepare(
                `UPDATE streams SET country = ?, name = ?, folder = ?, url = ?, retention_hours = ?, source_type = ?, resolver_config = ?,
                        kind = 'video', codec = 'aac', bitrate_kbps = NULL, bit_depth = NULL, updated_at = datetime('now') WHERE id = ?`
            ).run(country, name, folder, url, retention, sourceType, config, id);
            let derivedInfo = null;
            if (derived) {
                syncDerived();
            } else {
                const r = db
                    .prepare(
                        `INSERT INTO streams (country, name, folder, url, codec, bitrate_kbps, bit_depth, retention_hours, kind, derived_from, sort_order)
                         VALUES (?, ?, ?, ?, 'aac', NULL, NULL, NULL, 'audio', ?, ${nextSortOrder})`
                    )
                    .run(country, `${name}${AUDIO_NAME_SUFFIX}`, audioFolder, url, id);
                derivedInfo = { id: Number(r.lastInsertRowid), folder: audioFolder };
            }
            db.exec('COMMIT');
            const row = getStream(id);
            const info = derivedInfo || (derived ? { id: derived.id, folder: audioFolder } : null);
            return existing.kind === 'video' ? row : { ...row, derived: info };
        } catch (err) {
            db.exec('ROLLBACK');
            throw err;
        }
    }
    const quality = resolveQuality({ codec, bitrate_kbps, bit_depth });
    db.exec('BEGIN');
    try {
        db.prepare(
            `UPDATE streams SET country = ?, name = ?, folder = ?, url = ?, codec = ?, bitrate_kbps = ?, bit_depth = ?, retention_hours = ?,
                    kind = 'audio', source_type = ?, resolver_config = ?, probe_json = NULL, video_container = NULL, updated_at = datetime('now') WHERE id = ?`
        ).run(
            country,
            name,
            folder,
            url,
            quality.codec,
            quality.bitrate_kbps,
            quality.bit_depth,
            retention,
            sourceType,
            config,
            id
        );
        syncDerived();
        db.exec('COMMIT');
    } catch (err) {
        db.exec('ROLLBACK');
        throw err;
    }
    return getStream(id);
}
/**
 * Delete a stream by id. Returns true if a row was removed, false if the id did
 * not exist.
 */
function deleteStream(id) {
    const result = db.prepare('DELETE FROM streams WHERE id = ?').run(id);
    db.prepare('DELETE FROM streams WHERE derived_from = ?').run(id);
    return result.changes > 0;
}

/**
 * Reassign sort_order to every stream from the given ordered list of ids. The
 * set of ids must exactly match the current full set of stream ids (same
 * length, same members); any mismatch throws ReorderMismatchError and nothing
 * is written. On success each id's sort_order is set to its index in the array
 * inside a single transaction (rolled back on any error).
 */
function reorderStreams(orderedIds) {
    const currentIds = db
        .prepare('SELECT id FROM streams')
        .all()
        .map((r) => r.id);

    if (!Array.isArray(orderedIds) || orderedIds.length !== currentIds.length) {
        throw new ReorderMismatchError();
    }

    const currentSet = new Set(currentIds);
    const orderedSet = new Set(orderedIds);
    if (orderedSet.size !== orderedIds.length) {
        // duplicate ids in the input
        throw new ReorderMismatchError();
    }
    for (const id of orderedIds) {
        if (!currentSet.has(id)) {
            throw new ReorderMismatchError();
        }
    }

    db.exec('BEGIN');
    try {
        const stmt = db.prepare(
            "UPDATE streams SET sort_order = ?, updated_at = datetime('now') WHERE id = ?"
        );
        orderedIds.forEach((id, index) => {
            stmt.run(index, id);
        });
        db.exec('COMMIT');
    } catch (err) {
        db.exec('ROLLBACK');
        throw err;
    }
}

module.exports = {
    listStreams,
    getStream,
    getStreamByFolder,
    getDerivedStream,
    derivedAudioFolder,
    STREAM_COLUMNS,
    createStream,
    updateStream,
    deleteStream,
    reorderStreams,
    DuplicateFolderError,
    ReorderMismatchError,
};
