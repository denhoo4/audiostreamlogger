/** Dutch alert texts (user-facing). Plain text: no parse_mode, no escaping. */
const TZ = 'Europe/Amsterdam';

function fmtTime(date) {
    return new Intl.DateTimeFormat('nl-NL', {
        timeZone: TZ,
        hour: '2-digit',
        minute: '2-digit',
    }).format(date);
}

function list(names) {
    return names.map((n) => `• ${n}`).join('\n');
}

const messages = {
    test: () =>
        '[test] ✅ Testbericht van AudioStreamLogger. Telegram-meldingen werken.',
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
};

module.exports = { messages, fmtTime };
