#!/usr/bin/env node
// Browser check of the audio <-> video switch. TEST ONLY.
// Started by scripts/e2e-video.sh after e2e-video-checks.mjs (which writes
// /tmp/asl-videotest/state.json). Needs playwright-core (the wrapper installs it
// under /tmp/asl-videotest/pw) and a system Chromium; Playwright's bundled
// Chromium cannot decode H.264.
//
// The selectors come from FEAT-004: #stringSelector, #dateSelector,
// #hourSelector, #load, #mediaModeToggle, #videoPlayer, #downloadvideobutton.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const BASE = process.env.BASE;
const ROOT = process.env.ASL_ROOT;
const EVIDENCE = process.env.ASL_EVIDENCE_DIR;
const CHROMIUM = process.env.CHROMIUM_PATH || '/snap/bin/chromium';
if (!BASE || !/^\/tmp\/asl-videotest(-[a-z0-9]+)*$/.test(ROOT || '')) {
    console.error('refusing to run outside the isolated stack (use scripts/e2e-video.sh)');
    process.exit(2);
}
const { chromium } = require('playwright-core');
const state = JSON.parse(fs.readFileSync(path.join(ROOT, 'state.json'), 'utf8'));
const SCREENS = path.join(EVIDENCE, 'screens');
fs.mkdirSync(SCREENS, { recursive: true });
const TOLERANCE = 0.1; // seconds

let passes = 0;
const pass = (m) => { passes += 1; console.log(`PASS: ${m}`); };
let browser;
const fail = async (m) => { console.error(`FAIL: ${m}`); await browser?.close().catch(() => {}); process.exit(1); };
const check = async (c, m) => (c ? pass(m) : fail(m));

browser = await chromium.launch({ executablePath: CHROMIUM, headless: true, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
// VIDEO_BROWSER_MOBILE=1: Pixel-like Android Chrome emulation (phone playback of the mp4).
const MOBILE = process.env.VIDEO_BROWSER_MOBILE === '1';
const page = MOBILE
    ? await (await browser.newContext({
        viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true,
        userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
    })).newPage()
    : await browser.newPage({ viewport: { width: 1400, height: 900 } });
if (MOBILE) pass('mobile emulation: Pixel-like context (412x915, touch)');
// wavesurfer v7 keeps its <audio> element out of the DOM: record every created
// audio element, and the positions at each 'seeked' of audio and video.
await page.addInitScript(() => {
    window.__audios = [];
    window.__seeks = [];
    const orig = document.createElement.bind(document);
    document.createElement = (tag, opts) => {
        const el = orig(tag, opts);
        if (String(tag).toLowerCase() === 'audio') {
            window.__audios.push(el);
            // detached element: its events never reach document, so listen on it
            el.addEventListener('seeked', () => window.__seeks.push({ kind: 'audio', t: el.currentTime }));
        }
        return el;
    };
    document.addEventListener('seeked', (e) => {
        if (e.target.tagName === 'VIDEO') window.__seeks.push({ kind: 'video', t: e.target.currentTime });
    }, true);
});
const shot = (n) => page.screenshot({ path: path.join(SCREENS, `${n}.png`), fullPage: true });

// Gate: can this browser decode H.264 + AAC?
await page.goto(BASE);
const h264 = await page.evaluate(() => document.createElement('video').canPlayType('video/mp4; codecs="avc1.640028, mp4a.40.2"'));
if (!h264) {
    console.log('NOT VERIFIED: H.264 is not decodable in this browser, so the switch cannot be asserted with the recorded hour.');
    await browser.close();
    process.exit(0);
}
pass(`browser decodes H.264 (canPlayType "${h264}")`);

// Stream and hour are NativeSelects; the date is a Mantine DatePickerInput whose
// day buttons carry an aria-label like "21 December 2026".
await page.waitForSelector('#stringSelector');
await page.selectOption('#stringSelector', { label: state.stream });
await page.locator('#dateSelector').click();
const [yy, mm, dd] = state.date.split('-').map(Number);
const dayLabel = `${dd} ${new Date(yy, mm - 1, dd).toLocaleString('en-GB', { month: 'long' })} ${yy}`;
await page.locator(`button[aria-label="${dayLabel}"]:not([data-disabled])`).first().click();
await page.waitForFunction((h) => [...document.querySelectorAll('#hourSelector option')].some((o) => o.value === h), state.hour, { timeout: 15000 });
await page.selectOption('#hourSelector', state.hour);
await page.locator('#load').click();
await page.waitForSelector('#mediaModeToggle', { timeout: 30000 });
// One real mouse click on the visible SegmentedControl label (the radio input itself is visually hidden).
const clickMode = (m) => page.locator(`#mediaModeToggle label[for$="-${m}"]`).click();
await page.waitForFunction(() => {
    const r = [...document.querySelectorAll('#mediaModeToggle input[type=radio]')].find((i) => i.value === 'video' || /video/i.test(i.getAttribute('aria-label') || ''));
    return r && !r.disabled;
}, null, { timeout: 30000 });
pass('Video radio enabled for a final hour');
page.on('pageerror', (e) => console.log(`INFO: pageerror ${String(e.message).slice(0, 200)}`));
page.on('console', (m) => { if (m.type() === 'error') console.log(`INFO: console.error ${m.text().slice(0, 200)}`); });
// The app opens a final hour with a video in VIDEO mode (default); this script starts from audio.
// Wait until the mode has settled (the default switch to video can land a moment after load).
await page.waitForTimeout(2000);
if (await page.evaluate(() => { const v = document.querySelector('#videoPlayer'); return !!v && getComputedStyle(v).display !== 'none'; })) {
    await page.evaluate(() => document.querySelector('#videoPlayer').pause());
    await clickMode('audio');
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#videoPlayer')).display === 'none', null, { timeout: 15000 });
}
try {
    await page.waitForSelector('#waveform canvas, #waveform div', { timeout: 30000 });
} catch (e) {
    await shot('00-waveform-timeout').catch(() => {});
    console.log(`INFO: waveform html: ${(await page.evaluate(() => document.querySelector('#waveform')?.outerHTML?.slice(0, 600)))}`);
    throw e;
}
await page.waitForTimeout(1500);

// The wavesurfer media element is the one with a src.
const audioJs = `(window.__audios.find((a) => a.src) || document.querySelector('audio'))`;
const audioState = () => page.evaluate(`(() => { const a = ${audioJs}; return a ? { t: a.currentTime, paused: a.paused, rate: a.playbackRate } : null; })()`);
const off = state.avOffsetMs / 1000;
// Audio near 33 % of the hour by clicking the waveform, playback speed 1.5, play.
const wave = page.locator('#waveform').first();
const box = await wave.boundingBox();
if (box) await page.mouse.click(box.x + box.width * 0.33, box.y + box.height / 2);
await page.evaluate(`${audioJs}.playbackRate = 1.5`);
await page.keyboard.press('Space');
await page.waitForTimeout(1500);
let a0 = await audioState();
if (a0?.paused) { await page.evaluate(`${audioJs}.play()`); await page.waitForTimeout(1000); a0 = await audioState(); }
await check(a0 && a0.paused === false && a0.t > 1, `audio playing at ${a0?.t?.toFixed(3)} s, rate ${a0?.rate}`);
await shot('01-audio-view');

// Audio -> Video. The switch pauses the audio, seeks the video to audio + offset,
// then plays: the exact position comparison uses the paused audio time and the
// video time recorded at its 'seeked' event.
await page.evaluate('window.__seeks = []');
const t0 = Date.now();
await clickMode('video');
await page.waitForFunction(() => {
    const v = document.querySelector('#videoPlayer');
    return v && getComputedStyle(v).display !== 'none' && !v.paused && window.__seeks.some((s) => s.kind === 'video');
}, null, { timeout: 20000 });
const switchMs = Date.now() - t0;
const aPaused = await audioState();
const vSeek = await page.evaluate(() => window.__seeks.find((s) => s.kind === 'video').t);
const v = await page.evaluate(() => {
    const el = document.querySelector('#videoPlayer');
    return { t: el.currentTime, paused: el.paused, rate: el.playbackRate, w: el.videoWidth, h: el.videoHeight };
});
const d1 = Math.abs(vSeek - (aPaused.t + off));
console.log(`INFO: audio paused at ${aPaused.t.toFixed(3)} s, video seeked to ${vSeek.toFixed(3)} s, av_offset ${off.toFixed(3)} s, |diff| ${d1.toFixed(4)} s, switch ${switchMs} ms, video ${v.w}x${v.h}`);
await check(aPaused.paused === true, 'audio is paused while the video shows');
await check(d1 < TOLERANCE, `|video.currentTime - (audio + av_offset)| = ${d1.toFixed(4)} s < ${TOLERANCE} s`);
await check(v.paused === false, 'video is playing after the switch (play state carried)');
await check(v.rate === a0.rate, `playback rate carried over (${v.rate})`);
await check(v.w > 0 && v.h > 0, `video frames decoded (${v.w}x${v.h})`);
await page.waitForTimeout(2000);
await check(await page.evaluate(() => document.querySelector('#videoPlayer').currentTime) > vSeek + 1, 'video time advances (H.264 playback in the browser)');
await shot('02-video-view');

// Video -> Audio.
await page.evaluate('window.__seeks = []');
const t1 = Date.now();
await clickMode('audio');
await page.waitForFunction(() => getComputedStyle(document.querySelector('#videoPlayer')).display === 'none', null, { timeout: 15000 });
await page.waitForTimeout(300);
const backMs = Date.now() - t1;
const vPaused = await page.evaluate(() => { const el = document.querySelector('#videoPlayer'); return { t: el.currentTime, paused: el.paused }; });
const seeks = await page.evaluate(() => window.__seeks);
const aSeek = seeks.find((s) => s.kind === 'audio');
const a1 = await audioState();
const expBack = Math.max(0, vPaused.t - off);
const aStart = aSeek ? aSeek.t : null;
const d2 = aStart === null ? NaN : Math.abs(aStart - expBack);
console.log(`INFO: video paused at ${vPaused.t.toFixed(3)} s -> audio seeked to ${aStart?.toFixed(3)} s (expected ${expBack.toFixed(3)} s), |diff| ${Number.isFinite(d2) ? d2.toFixed(4) : 'n/a'} s, switch ${backMs} ms`);
await check(vPaused.paused === true, 'video paused after switching back');
await check(d2 < TOLERANCE, `|audio - (video - av_offset)| = ${Number.isFinite(d2) ? d2.toFixed(4) : 'n/a'} s < ${TOLERANCE} s`);
await check(a1.paused === false, 'audio is playing again (play state carried)');
await check(a1.rate === v.rate, `audio playback rate carried back (${a1.rate})`);
await shot('03-back-to-audio');

// Paused switch: the state "paused" is carried as well.
await page.evaluate(`${audioJs}.pause()`);
await page.waitForTimeout(300);
await clickMode('video');
await page.waitForFunction(() => getComputedStyle(document.querySelector('#videoPlayer')).display !== 'none', null, { timeout: 15000 });
await page.waitForTimeout(500);
const p = await page.evaluate(() => document.querySelector('#videoPlayer').paused);
await check(p === true, 'paused audio switches to a paused video');
await clickMode('audio');
await page.waitForTimeout(500);

// Skip buttons keep working in video mode (same checks as e2e-conv-browser.mjs).
await clickMode('video');
await page.waitForFunction(() => getComputedStyle(document.querySelector('#videoPlayer')).display !== 'none', null, { timeout: 15000 });
await page.evaluate(() => document.querySelector('#videoPlayer').pause());
{
    const skip = page.locator('.skip-button');
    await check((await skip.count()) === 6, 'six skip buttons exist in video mode');
    let ok = true;
    for (let i = 0; i < 6; i += 1) if (!(await skip.nth(i).isVisible()) || !(await skip.nth(i).isEnabled())) ok = false;
    await check(ok, 'all skip buttons are visible and enabled in video mode');
    const vt = () => page.evaluate(() => document.querySelector('#videoPlayer').currentTime);
    await page.evaluate(() => { document.querySelector('#videoPlayer').currentTime = 25; });
    await page.waitForTimeout(500);
    for (const val of [10, -10]) {
        const before = await vt();
        await page.locator(`.skip-button[data-value="${val}"]`).click();
        await page.waitForTimeout(500);
        const after = await vt();
        await check(Math.abs(after - before - val) < 0.15, `skip ${val > 0 ? '+' : ''}${val}s in video mode: ${before.toFixed(2)} -> ${after.toFixed(2)}`);
    }
}
await clickMode('audio');
await page.waitForTimeout(500);
// Download link of the video.
const href = await page.locator('#downloadvideobutton').getAttribute('href');
await check(new URL(href, BASE).pathname === `/video/${state.folder}/${state.file}`, `video download link points at ${href}`);
await check((await page.locator('#downloadvideobutton').getAttribute('download')) === state.file, `video download file name is the real file ${state.file}`);

await page.goto(`${BASE}/settings`);
// Throwaway admin of the isolated DB only.
await page.getByLabel('Username').fill(process.env.ASL_ADMIN_USER || 'admin');
await page.getByLabel('Password').fill(process.env.ASL_ADMIN_PASSWORD || 'test-admin-password');
await page.getByRole('button', { name: 'Sign in' }).click();
await page.getByText(state.stream).first().waitFor({ timeout: 20000 });
await check(true, 'streams admin lists the video stream after admin sign-in');
await page.waitForTimeout(1500);
await shot('04-streams-admin');
await browser.close();
console.log(`ALL PASSED (${passes} checks)`);
