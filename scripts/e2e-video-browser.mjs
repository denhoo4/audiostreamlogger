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
if (!BASE || ROOT !== '/tmp/asl-videotest') {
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
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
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

// Mantine Select helper: open by id, pick the option by visible text.
async function pick(id, text) {
    await page.locator(id).click();
    await page.getByRole('option', { name: text, exact: false }).first().click();
}
await pick('#stringSelector', state.stream);
await pick('#dateSelector', state.date);
await pick('#hourSelector', state.hour);
await page.locator('#load').click();
await page.waitForSelector('#mediaModeToggle', { timeout: 30000 });
const videoRadio = page.getByRole('radio', { name: 'Video' });
await page.waitForFunction(() => {
    const r = [...document.querySelectorAll('#mediaModeToggle input[type=radio]')].find((i) => i.value === 'video' || /video/i.test(i.getAttribute('aria-label') || ''));
    return r && !r.disabled;
}, null, { timeout: 30000 });
pass('Video radio enabled for a final hour');
await shot('01-audio-view');

const audioTime = () => page.evaluate(() => {
    const a = document.querySelector('audio');
    return a ? a.currentTime : NaN;
});
// Start audio near 20 s by clicking the waveform, then play.
const wave = page.locator('#waveform, [data-testid="waveform"]').first();
const box = await wave.boundingBox();
if (box) await page.mouse.click(box.x + box.width * 0.33, box.y + box.height / 2);
await page.keyboard.press('Space');
await page.waitForTimeout(1500);
const aBefore = await audioTime();
const rateBefore = await page.evaluate(() => document.querySelector('audio')?.playbackRate);

const t0 = Date.now();
await videoRadio.check({ force: true });
await page.waitForFunction(() => {
    const v = document.querySelector('#videoPlayer');
    return v && v.readyState >= 2 && getComputedStyle(v).display !== 'none' && !v.seeking;
}, null, { timeout: 15000 });
const switchMs = Date.now() - t0;
const v = await page.evaluate(() => {
    const el = document.querySelector('#videoPlayer');
    return { t: el.currentTime, paused: el.paused, rate: el.playbackRate };
});
const expected = aBefore + state.avOffsetMs / 1000;
console.log(`INFO: audio ${aBefore.toFixed(3)} s -> video ${v.t.toFixed(3)} s (expected about ${expected.toFixed(3)} s), switch ${switchMs} ms`);
// The audio kept running for the switch duration, so allow that on top of the tolerance.
await check(Math.abs(v.t - expected) < TOLERANCE + switchMs / 1000, 'video position matches audio position + av offset');
await check(v.paused === false, 'video is playing after the switch');
await check(v.rate === rateBefore, 'playback rate carried over');
await page.waitForTimeout(1000);
await shot('02-video-view');

const vBefore = await page.evaluate(() => document.querySelector('#videoPlayer').currentTime);
const t1 = Date.now();
await page.getByRole('radio', { name: 'Audio' }).check({ force: true });
await page.waitForFunction(() => getComputedStyle(document.querySelector('#videoPlayer')).display === 'none', null, { timeout: 15000 });
const backMs = Date.now() - t1;
const aAfter = await audioTime();
const expBack = Math.max(0, vBefore - state.avOffsetMs / 1000);
console.log(`INFO: video ${vBefore.toFixed(3)} s -> audio ${aAfter.toFixed(3)} s (expected about ${expBack.toFixed(3)} s), switch ${backMs} ms`);
await check(Math.abs(aAfter - expBack) < TOLERANCE + backMs / 1000 + 1, 'audio position matches video position - av offset');
await shot('03-back-to-audio');

// Download link of the video.
const href = await page.locator('#downloadvideobutton').getAttribute('href');
await check(href === `/video/${state.folder}/${state.file}`, `video download link points at ${href}`);

await page.goto(`${BASE}/settings`);
await page.waitForTimeout(2000);
await shot('04-streams-admin');
await browser.close();
console.log(`ALL PASSED (${passes} checks)`);
