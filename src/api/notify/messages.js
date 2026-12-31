/** Dutch alert texts (user-facing). Plain text: no parse_mode, no escaping. */
const TZ = 'Europe/Amsterdam';

function fmtTime(date) {
    return new Intl.DateTimeFormat('nl-NL', {
        timeZone: TZ,
        hour: '2-digit',
        minute: '2-digit',
    }).format(date);
}

/** "14:05" today, "30-12 14:05" for another day. */
function fmtSince(date, now) {
    const day = (d) =>
        new Intl.DateTimeFormat('nl-NL', { timeZone: TZ, day: '2-digit', month: '2-digit' }).format(d);
    return day(date) === day(now) ? fmtTime(date) : `${day(date)} ${fmtTime(date)}`;
}

function list(names) {
    return names.map((n) => `• ${n}`).join('\n');
}

/** Problems that stay open until they are solved, as a line in the daily reminder. */
const PROBLEM = {
    stream_down: (p) => `${p.name} neemt niet op`,
    source_failing: (p) => `Bron van ${p.name} mislukt`,
    disk_high: (p) => (p.pct ? `Schijf is voor ${p.pct}% vol` : 'Schijf is bijna vol'),
    recorder_stale: () => 'Recorder reageert niet',
};

const messages = {
    test: (channel) =>
        `[test] ✅ Testbericht van AudioStreamLogger. Meldingen via ${channel} werken.`,
    streamsDown: (names) =>
        names.length === 1
            ? `🔴 Stream ${names[0]} ligt al 10+ minuten uit`
            : `🔴 ${names.length} streams liggen al 10+ minuten uit:\n${list(names)}`,
    streamsRecovered: (names) =>
        names.length === 1
            ? `🟢 Stream ${names[0]} neemt weer op`
            : `🟢 ${names.length} streams nemen weer op:\n${list(names)}`,
    sourceFailing: (name, failures, reason) =>
        `🔴 Bron van ${name} mislukt (${failures}x achter elkaar)${reason ? `: ${reason}` : ''}`,
    sourceRecovered: (name) => `🟢 Bron van ${name} werkt weer`,
    hoursMissing: (names, date, hour) =>
        `⚠️ Uur ontbreekt (${date} ${hour}:00):\n${list(names)}`,
    diskHigh: (pct) => `💾 Schijf is voor ${pct}% vol`,
    diskRecovered: (pct) => `💾 Schijf is weer onder de drempel (${pct}% vol)`,
    jobFailed: (type, detail) =>
        detail === 'worker restarted mid-job'
            ? `❌ Worker-job ${type} onderbroken door een herstart van de worker`
            : `❌ Worker-job ${type} mislukt`,
    recorderStale: (since) =>
        `🫀 Recorder reageert niet meer sinds ${fmtTime(since)}`,
    recorderRecovered: () => '🫀 Recorder reageert weer',
    /** problems: [{ kind, name, pct, openedAt: Date }] */
    reminder: (problems, now) =>
        `⏰ Nog niet opgelost:\n${list(
            problems.map((p) => `${PROBLEM[p.kind](p)} (sinds ${fmtSince(p.openedAt, now)})`)
        )}`,
    /** A message that could not be delivered right away says when it was true. */
    late: (text, createdAt) => `${text}\n(melding van ${fmtTime(createdAt)})`,
};

module.exports = { messages, fmtTime };
