/**
 * Turn the recorder's fragmented MP4 into a regular MP4 without rewriting it.
 *
 * The recorder writes ftyp, a moov without samples, then moof/mdat pairs. The
 * media bytes are already in their final order, only the index is missing. So the
 * samples stay where they are: every moof is read once, one complete moov is
 * appended, and the old moov at the start gets the header of an mdat box that
 * spans all fragments. A player then sees `ftyp mdat moov`. (ffmpeg 7.1 does the
 * same at the end of a recording with `-movflags hybrid_fragmented`.)
 *
 * An hour costs a few MB of writes instead of the size of the video. The order of
 * the steps keeps the file readable after a crash at any point:
 *   1. drop everything after the last fragment that is needed (the overlap);
 *   2. append the new moov and fsync: still a fragmented file, a reader ignores
 *      the second moov and the next run replaces it;
 *   3. write the 16-byte mdat header (one sector) and fsync: now a regular file.
 * undo() reverses step 3 and 2 when the result does not verify.
 *
 * Anything outside the recorder's own layout throws before the file is touched;
 * the caller then remuxes with ffmpeg.
 */
const fs = require('fs');

const HEAD_READ = 16 * 1024; // a moof of a 2 s fragment is 1 to 2 KB
const MAX_BOX = 64 * 1024 * 1024; // sanity limit for a moov or moof
const U32 = 0xffffffff;
const NON_SYNC = 0x00010000;

class UnsupportedLayout extends Error {}
const bad = (why) => new UnsupportedLayout(`cannot index in place: ${why}`);

/** Child boxes of buf[start, end) as { type, start, body, end }. */
function children(buf, start, end) {
    const out = [];
    let pos = start;
    while (pos + 8 <= end) {
        const size = buf.readUInt32BE(pos);
        if (size < 8 || pos + size > end) {
            throw bad(`broken box at ${pos}`);
        }
        out.push({ type: buf.toString('latin1', pos + 4, pos + 8), start: pos, body: pos + 8, end: pos + size });
        pos += size;
    }
    return out;
}
function child(buf, box, type) {
    const found = children(buf, box.body, box.end).filter((b) => b.type === type);
    if (found.length !== 1) {
        throw bad(`${found.length} ${type} boxes in ${box.type}`);
    }
    return found[0];
}
const raw = (buf, box) => buf.subarray(box.start, box.end);

function makeBox(type, ...parts) {
    const head = Buffer.alloc(8);
    const size = parts.reduce((t, p) => t + p.length, 8);
    head.writeUInt32BE(size, 0);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, ...parts], size);
}
/** Full box holding a count and a flat table of 32-bit numbers, `perEntry` per entry. */
function makeTable(type, version, prefix, numbers, perEntry) {
    const b = Buffer.alloc(4 + 4 * prefix.length + 4 + 4 * numbers.length);
    b.writeUInt8(version, 0);
    let p = 4;
    for (const n of prefix) {
        p = b.writeUInt32BE(n, p);
    }
    p = b.writeUInt32BE(numbers.length / perEntry, p);
    for (const n of numbers) {
        p = n < 0 ? b.writeInt32BE(n, p) : b.writeUInt32BE(n, p);
    }
    return makeBox(type, b);
}
/** Run-length encode into [count, value, ...]. */
function runs(values) {
    const out = [];
    for (const v of values) {
        if (out.length > 0 && out[out.length - 1] === v) {
            out[out.length - 2] += 1;
        } else {
            out.push(1, v);
        }
    }
    return out;
}

/** Tracks, defaults and edit lists of the recorder's moov. */
function parseMoov(buf) {
    const moov = children(buf, 0, buf.length)[0];
    const kids = children(buf, moov.body, moov.end);
    const mvhd = child(buf, moov, 'mvhd');
    const movieScale = buf.readUInt32BE(mvhd.body + (buf[mvhd.body] === 1 ? 20 : 12));
    const mvex = child(buf, moov, 'mvex');
    const trex = new Map(
        children(buf, mvex.body, mvex.end)
            .filter((b) => b.type === 'trex')
            .map((b) => [
                buf.readUInt32BE(b.body + 4),
                { duration: buf.readUInt32BE(b.body + 12), size: buf.readUInt32BE(b.body + 16), flags: buf.readUInt32BE(b.body + 20) },
            ])
    );
    const tracks = kids
        .filter((b) => b.type === 'trak')
        .map((trak) => {
            const tkhd = child(buf, trak, 'tkhd');
            const mdia = child(buf, trak, 'mdia');
            const mdhd = child(buf, mdia, 'mdhd');
            const hdlr = child(buf, mdia, 'hdlr');
            const stbl = child(buf, child(buf, mdia, 'minf'), 'stbl');
            const stsd = child(buf, stbl, 'stsd');
            const id = buf.readUInt32BE(tkhd.body + (buf[tkhd.body] === 1 ? 20 : 12));
            if (buf.readUInt32BE(stsd.body + 4) !== 1) {
                throw bad('more than one sample description');
            }
            if (buf.readUInt32BE(child(buf, stbl, 'stsz').body + 8) !== 0) {
                throw bad('the first moov already has samples');
            }
            if (!trex.has(id)) {
                throw bad(`no trex for track ${id}`);
            }
            return {
                id, trak, tkhd, mdia, mdhd, stbl, stsd,
                handler: buf.toString('latin1', hdlr.body + 8, hdlr.body + 12),
                scale: buf.readUInt32BE(mdhd.body + (buf[mdhd.body] === 1 ? 20 : 12)),
                trex: trex.get(id),
                ...parseEdits(buf, trak),
                // One entry per sample; chunks hold [offset, first sample index].
                dts: [], cts: [], size: [], sync: [], lastDuration: 0, chunks: [],
            };
        });
    if (tracks.length === 0 || !movieScale || tracks.some((t) => !t.scale)) {
        throw bad('no usable tracks');
    }
    return { buf, kids, mvhd, movieScale, tracks };
}

/** Leading empty edits (delay, in movie time) and the media time where the track starts. */
function parseEdits(buf, trak) {
    const edts = children(buf, trak.body, trak.end).find((b) => b.type === 'edts');
    let delay = 0;
    let mediaTime = 0;
    if (edts) {
        const elst = child(buf, edts, 'elst');
        const v1 = buf[elst.body] === 1;
        const count = buf.readUInt32BE(elst.body + 4);
        let p = elst.body + 8;
        for (let i = 0; i < count; i++) {
            const duration = v1 ? Number(buf.readBigUInt64BE(p)) : buf.readUInt32BE(p);
            const time = v1 ? Number(buf.readBigInt64BE(p + 8)) : buf.readInt32BE(p + 4);
            p += v1 ? 20 : 12;
            if (time === -1 && i < count - 1) {
                delay += duration;
            } else if (i === count - 1 && time >= 0) {
                mediaTime = time;
            } else {
                throw bad('unknown edit list');
            }
        }
    }
    return { delay, mediaTime };
}

/** Add the samples of one moof (at file offset `moofPos`) to its tracks. */
function parseMoof(buf, moofPos, dataEnd, byId) {
    const moof = children(buf, 0, buf.length)[0];
    for (const traf of children(buf, moof.body, moof.end).filter((b) => b.type === 'traf')) {
        const tfhd = child(buf, traf, 'tfhd');
        const flags = buf.readUInt32BE(tfhd.body) & 0xffffff;
        const track = byId.get(buf.readUInt32BE(tfhd.body + 4));
        // Offsets relative to the moof (default-base-is-moof) is what the recorder writes.
        if (!track || flags & 0x1 || !(flags & 0x20000)) {
            throw bad('unknown track or data offset base');
        }
        let p = tfhd.body + 8;
        const next = () => (p += 4) && buf.readUInt32BE(p - 4);
        if (flags & 0x2 && next() !== 1) {
            throw bad('another sample description');
        }
        const defDuration = flags & 0x8 ? next() : track.trex.duration;
        const defSize = flags & 0x10 ? next() : track.trex.size;
        const defFlags = flags & 0x20 ? next() : track.trex.flags;
        const tfdt = child(buf, traf, 'tfdt');
        let dts = buf[tfdt.body] === 1 ? Number(buf.readBigUInt64BE(tfdt.body + 4)) : buf.readUInt32BE(tfdt.body + 4);
        let offset = null;
        for (const trun of children(buf, traf.body, traf.end).filter((b) => b.type === 'trun')) {
            const f = buf.readUInt32BE(trun.body) & 0xffffff;
            const count = buf.readUInt32BE(trun.body + 4);
            p = trun.body + 8;
            if (f & 0x1) {
                offset = moofPos + buf.readInt32BE(p);
                p += 4;
            } else if (offset === null) {
                throw bad('trun without a data offset');
            }
            const firstFlags = f & 0x4 ? next() : null;
            if (count > 0) {
                track.chunks.push([offset, track.dts.length]);
            }
            for (let i = 0; i < count; i++) {
                const duration = f & 0x100 ? next() : defDuration;
                const size = f & 0x200 ? next() : defSize;
                const own = f & 0x400 ? next() : i === 0 && firstFlags !== null ? firstFlags : defFlags;
                const cts = f & 0x800 ? next() | 0 : 0;
                if (track.dts.length > 0 && dts <= track.dts[track.dts.length - 1]) {
                    throw bad(`timestamps of track ${track.id} do not increase`);
                }
                track.dts.push(dts);
                track.cts.push(cts);
                track.size.push(size);
                track.sync.push(!(own & NON_SYNC));
                track.lastDuration = duration;
                dts += duration;
                offset += size;
            }
            if (p > trun.end || offset > dataEnd) {
                throw bad('samples outside their fragment');
            }
        }
    }
}

/** Read the whole index of a fragmented file: { head, tracks, fragments, headPos, headSize }. */
async function readFragments(fh, fileSize) {
    const window = Buffer.alloc(HEAD_READ);
    let winPos = 0;
    let winLen = 0;
    // One read per fragment: the mdat header and the next moof sit next to each other.
    const read = async (pos, length) => {
        if (pos >= winPos && pos + length <= winPos + winLen) {
            return window.subarray(pos - winPos, pos - winPos + length);
        }
        if (length > MAX_BOX || pos + length > fileSize) {
            throw bad(`incomplete box at ${pos}`);
        }
        const target = length > HEAD_READ ? Buffer.alloc(length) : window;
        let got = 0;
        while (got < target.length) {
            const { bytesRead } = await fh.read(target, got, target.length - got, pos + got);
            if (bytesRead === 0) break;
            got += bytesRead;
        }
        if (target === window) {
            winPos = pos;
            winLen = got;
        }
        if (got < length) {
            throw bad(`short read at ${pos}`);
        }
        return target.subarray(0, length);
    };
    let head = null;
    let headPos = 0;
    let moof = null;
    const fragments = [];
    let pos = 0;
    while (pos + 8 <= fileSize) {
        const h = Buffer.from(await read(pos, Math.min(16, fileSize - pos)));
        const type = h.toString('latin1', 4, 8);
        let size = h.readUInt32BE(0);
        let header = 8;
        if (size === 1 && h.length === 16) {
            size = Number(h.readBigUInt64BE(8));
            header = 16;
        }
        if (type === 'moov' && head !== null) {
            break; // index of an interrupted run: written again
        }
        if (size < header || pos + size > fileSize) {
            throw bad(`incomplete ${JSON.stringify(type)} box at ${pos}`);
        }
        if (type === 'moov') {
            headPos = pos;
            head = parseMoov(Buffer.from(await read(pos, size)));
            head.size = size;
            head.byId = new Map(head.tracks.map((t) => [t.id, t]));
        } else if (type === 'moof') {
            if (head === null || moof !== null) {
                throw bad('moof without its moov or mdat');
            }
            moof = { pos, buf: Buffer.from(await read(pos, size)) };
        } else if (type === 'mdat') {
            if (moof === null) {
                throw bad('mdat without a moof');
            }
            const firsts = head.tracks.map((t) => t.dts.length);
            parseMoof(moof.buf, moof.pos, pos + size, head.byId);
            fragments.push({ end: pos + size, firsts });
            moof = null;
        } else if (!['ftyp', 'styp', 'sidx', 'free', 'mfra'].includes(type)) {
            throw bad(`unexpected ${JSON.stringify(type)} box`);
        }
        pos += size;
    }
    if (head === null || moof !== null || fragments.length === 0) {
        throw bad('no complete fragments');
    }
    return { head, headPos, fragments };
}

/**
 * Number of samples to keep per track: those whose decode time lies before
 * keepSeconds after the start of the file, the same rule as `ffmpeg -t` with
 * stream copy.
 */
function countKept(head, keepSeconds) {
    const at = (t, time) => t.delay / head.movieScale + (time - t.mediaTime) / t.scale;
    const used = head.tracks.filter((t) => t.dts.length > 0);
    const start = Math.min(...used.map((t) => at(t, t.dts[0] + t.cts[0])));
    for (const t of head.tracks) {
        t.kept = t.dts.length;
        if (keepSeconds !== null) {
            while (t.kept > 0 && at(t, t.dts[t.kept - 1]) - start >= keepSeconds - 1e-6) {
                t.kept -= 1;
            }
        }
    }
}

function withDuration(buf, box, v0At, v1At, value) {
    const out = Buffer.from(raw(buf, box));
    if (out[8] === 1) {
        out.writeBigUInt64BE(BigInt(value), 8 + v1At);
    } else {
        if (value > U32) {
            throw bad('duration too long');
        }
        out.writeUInt32BE(value, 8 + v0At);
    }
    return out;
}

function buildTrak(head, t) {
    const { buf, movieScale } = head;
    const n = t.kept;
    const base = n > 0 ? t.dts[0] : 0;
    const durations = [];
    let end = 0; // presentation end, relative to base
    for (let i = 0; i < n; i++) {
        // The next decode time wins over the duration the recorder guessed.
        const d = i + 1 < t.dts.length ? t.dts[i + 1] - t.dts[i] : t.lastDuration;
        durations.push(d);
        end = Math.max(end, t.dts[i] - base + t.cts[i] + d);
    }
    const mediaDuration = durations.reduce((a, b) => a + b, 0);
    // Decode times restart at 0 in a regular file, so shift the edit by the first one.
    let mediaTime = t.mediaTime - base;
    let delay = t.delay;
    if (mediaTime < 0) {
        delay += Math.round((-mediaTime * movieScale) / t.scale);
        mediaTime = 0;
    }
    const editDuration = Math.ceil((Math.max(0, end - mediaTime) * movieScale) / t.scale);
    const edits = [...(delay > 0 ? [delay, -1, 0x10000] : []), editDuration, mediaTime, 0x10000];

    const chunks = t.chunks.filter(([, first]) => first < n);
    const stsc = [];
    chunks.forEach(([, first], i) => {
        const count = (i + 1 < chunks.length ? chunks[i + 1][1] : n) - first;
        if (stsc.length === 0 || stsc[stsc.length - 2] !== count) {
            stsc.push(i + 1, count, 1);
        }
    });
    const syncs = [];
    for (let i = 0; i < n; i++) {
        if (t.sync[i]) syncs.push(i + 1);
    }
    const cts = t.cts.slice(0, n);
    const sizes = t.size.slice(0, n);
    const co64 = chunks.some(([offset]) => offset > U32);
    let offsets;
    if (co64) {
        const b = Buffer.alloc(8 + 8 * chunks.length);
        b.writeUInt32BE(chunks.length, 4);
        chunks.forEach(([offset], i) => b.writeBigUInt64BE(BigInt(offset), 8 + 8 * i));
        offsets = makeBox('co64', b);
    } else {
        offsets = makeTable('stco', 0, [], chunks.map(([offset]) => offset), 1);
    }
    const stbl = makeBox(
        'stbl',
        raw(buf, t.stsd),
        makeTable('stts', 0, [], runs(durations), 2),
        ...(syncs.length < n ? [makeTable('stss', 0, [], syncs, 1)] : []),
        ...(cts.some((c) => c !== 0) ? [makeTable('ctts', cts.some((c) => c < 0) ? 1 : 0, [], runs(cts), 2)] : []),
        makeTable('stsc', 0, [], stsc, 3),
        makeTable('stsz', 0, [0], sizes, 1),
        offsets
    );
    const minf = child(buf, t.mdia, 'minf');
    const swap = (box, map) =>
        makeBox(box.type, ...children(buf, box.body, box.end).map((b) => map[b.type] ?? raw(buf, b)));
    const mdia = swap(t.mdia, {
        mdhd: withDuration(buf, t.mdhd, 16, 24, mediaDuration),
        minf: swap(minf, { stbl }),
    });
    const trackDuration = delay + editDuration;
    const tkhd = withDuration(buf, t.tkhd, 20, 28, trackDuration);
    const edts = makeBox('edts', makeTable('elst', 0, [], edits, 3));
    const rest = children(buf, t.trak.body, t.trak.end).filter((b) => !['tkhd', 'edts', 'mdia'].includes(b.type));
    return { trackDuration, box: makeBox('trak', tkhd, edts, mdia, ...rest.map((b) => raw(buf, b))) };
}

function buildMoov(head) {
    const traks = head.tracks.map((t) => buildTrak(head, t));
    const duration = Math.max(...traks.map((t) => t.trackDuration));
    const others = head.kids.filter((b) => !['mvhd', 'trak', 'mvex'].includes(b.type));
    const mvhd = withDuration(head.buf, head.mvhd, 16, 24, duration);
    const moov = makeBox('moov', mvhd, ...traks.map((t) => t.box), ...others.map((b) => raw(head.buf, b)));
    return { moov, seconds: duration / head.movieScale };
}

async function writeAll(fh, buf, pos) {
    let done = 0;
    while (done < buf.length) {
        const { bytesWritten } = await fh.write(buf, done, buf.length - done, pos + done);
        done += bytesWritten;
    }
}

/**
 * Index `filePath` in place, keeping the first keepSeconds (null = everything).
 * minSeconds: refuse, before any change, when the index covers less than this.
 * Resolves with { seconds, undo }; undo() makes it the fragmented file again.
 */
async function indexInPlace(filePath, { keepSeconds = null, minSeconds = 0 } = {}) {
    const fh = await fs.promises.open(filePath, 'r+');
    try {
        const { size: fileSize } = await fh.stat();
        const { head, headPos, fragments } = await readFragments(fh, fileSize);
        countKept(head, keepSeconds);
        const { moov, seconds } = buildMoov(head);
        if (!(seconds >= minSeconds)) {
            throw bad(`the fragments hold ${seconds}s, expected at least ${minSeconds}s`);
        }
        // Whole fragments only, so the file stays a valid fragmented MP4 until step 3.
        const last = fragments.findLastIndex((f) => head.tracks.some((t, i) => f.firsts[i] < t.kept));
        const end = fragments[last].end;

        await fh.truncate(end);
        await writeAll(fh, moov, end);
        await fh.sync();
        const original = head.buf.subarray(0, 16);
        const header = Buffer.alloc(16);
        header.writeUInt32BE(1, 0);
        header.write('mdat', 4, 'latin1');
        header.writeBigUInt64BE(BigInt(end - headPos), 8);
        await writeAll(fh, header, headPos);
        await fh.sync();

        const undo = async () => {
            const again = await fs.promises.open(filePath, 'r+');
            try {
                await writeAll(again, original, headPos);
                await again.sync();
                await again.truncate(end);
            } finally {
                await again.close();
            }
        };
        return { seconds, undo };
    } finally {
        await fh.close();
    }
}

module.exports = { indexInPlace, UnsupportedLayout };
