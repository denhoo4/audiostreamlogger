#!/usr/bin/env node
// Browser checks for the isolated converter/resolver stack. TEST ONLY.
//
//   NODE_PATH=/tmp/asl-videotest-conv/pw/node_modules BASE=http://127.0.0.1:19731 \
//     node scripts/e2e-conv-browser.mjs streams|player
//
// streams: Type column, no companion row, same row layout for video, conversion in the editor
// (refused for an audio-only source, accepted for a source with video).
// player:  skip buttons, play/pause, speed and the shared position in video mode (feature 4)
//          plus the mixed-history player.
// Needs playwright-core and the system Chromium (/snap/bin/chromium decodes H.264).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const BASE = process.env.BASE || 'http://127.0.0.1:19731';
const EVIDENCE = process.env.EVIDENCE;
const SCREENS = EVIDENCE;
const phase = process.argv[2];
if (!BASE.includes('19731')) { console.error('refusing: not the isolated stack'); process.exit(2); }
const { chromium } = require('playwright-core');
let passes = 0;
let failures = 0;
const pass = (m) => { passes += 1; console.log(`PASS: ${m}`); };
const fail = (m) => { failures += 1; console.log(`FAIL: ${m}`); };
const check = (c, m) => (c ? pass(m) : fail(m));
const info = (m) => console.log(`INFO: ${m}`);
const browser = await chromium.launch({ executablePath: '/snap/bin/chromium', headless: true, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
await page.addInitScript(() => {
    window.__audios = [];
    const orig = document.createElement.bind(document);
    document.createElement = (tag, opts) => { const el = orig(tag, opts); if (String(tag).toLowerCase() === 'audio') window.__audios.push(el); return el; };
});
const shot = (n) => page.screenshot({ path: path.join(SCREENS, `${n}.png`), fullPage: true });
async function admin() {
    await page.goto(`${BASE}/settings`);
    if (await page.getByLabel('Username').count()) {
        await page.getByLabel('Username').fill('admin');
        await page.getByLabel('Password').fill('test-admin-password');
        await page.getByRole('button', { name: 'Sign in' }).click();
    }
    await page.getByText('Conv A2V').first().waitFor({ timeout: 20000 });
    await page.waitForTimeout(800);
}
const rowOf = (name) => page.locator('tr', { has: page.getByText(name, { exact: true }) }).first();

async function streams() {
    await admin();
    await shot('f1-streams-table');
    const headers = await page.locator('thead th').allInnerTexts();
    info(`table headers: ${JSON.stringify(headers)}`);
    check(headers.includes('Type'), 'Streams table has a Type column');
    const types = await page.locator('[data-testid="stream-type"]').allInnerTexts();
    info(`Type cells: ${JSON.stringify(types)}`);
    check(types.includes('Audio') && types.includes('Video + Audio'), 'Type shows "Audio" and "Video + Audio"');
    const body = await page.locator('main, body').first().innerText();
    check(!/Audio version of/.test(body) && !/Audio track of the video recording/.test(body), 'no "Audio version of ..." sub-row text anywhere');
    check(!/conv-a2v-audio|conv-v2a-audio/.test(body), 'derived companion folders (<folder>-audio) are not shown in the Streams tab');
    const names = await page.locator('td[class*="streamNameCell"]').allInnerTexts();
    check(!names.some((n) => /audio$/i.test(n.trim()) && /^Conv .*audio$/i.test(n.trim())), `no companion row among the ${names.length} stream rows`);
    const cells = async (name) => rowOf(name).locator('td').count();
    const [a, v] = [await cells('Conv V2A'), await cells('Conv A2V')];
    check(a === v && a > 0, `audio row and video row have the same number of columns (${a} vs ${v})`);
    const actions = async (name) => (await rowOf(name).getByRole('button').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')))).map((l) => l.replace(/Conv [A-Z0-9a-z ]+?(?= up| down|$)/, '<name>'));
    const aa = await actions('Conv V2A'); const va = await actions('Conv A2V');
    check(JSON.stringify(aa) === JSON.stringify(va), `same action buttons for audio and video rows: ${JSON.stringify(va)}`);
    // inline editor of a video row vs an audio row
    await page.getByRole('button', { name: 'Edit Conv A2V' }).click();
    await page.getByLabel('Kind').waitFor();
    await shot('f1-video-row-editor');
    check((await page.getByLabel('URL').count()) === 1 && (await page.getByLabel('Name').count()) === 1, 'video row opens the same inline editor (Name, Country, URL, Kind)');
    check(!(await page.locator('select[aria-label="Source type"], [aria-label="Source type"]').count()), 'no Source type dropdown in the editor');
    await page.getByRole('button', { name: 'Cancel edit' }).click();
    // F2 via the UI: refused conversion for an audio-only (mp3) source
    await page.getByRole('button', { name: 'Edit Conv Refuse' }).click();
    await page.getByLabel('Kind').selectOption('video');
    await page.getByTestId('conversion-note').waitFor();
    await shot('f2-convert-note');
    await page.getByRole('button', { name: 'Save Conv Refuse' }).click();
    await page.getByRole('alert').filter({ hasText: /no video stream/i }).waitFor({ timeout: 40000 });
    pass('UI: audio->video refused with the message "' + (await page.getByRole('alert').filter({ hasText: /no video stream/i }).first().innerText()).replace(/\s+/g, ' ').slice(0, 120) + '"');
    await shot('f2-convert-refused');
    await page.getByRole('button', { name: 'Cancel edit' }).click();
    // accepted for a source with video
    await page.getByRole('button', { name: 'Edit Conv UI' }).click();
    await page.getByLabel('Kind').selectOption('video');
    await page.getByRole('button', { name: 'Save Conv UI' }).click();
    await page.getByText(/Recording as Video \+ Audio from the next hour/i).waitFor({ timeout: 40000 });
    pass('UI: audio->video accepted, notice "Recording as Video + Audio from the next hour. Past recordings are kept."');
    await page.waitForTimeout(800);
    await shot('f2-convert-accepted');
    check((await rowOf('Conv UI').locator('[data-testid="stream-type"]').innerText()) === 'Video + Audio', 'Conv UI row now shows Video + Audio');
    // and back (video -> audio) through the editor
    await page.getByRole('button', { name: 'Edit Conv UI' }).click();
    await page.getByLabel('Kind').selectOption('audio');
    await page.getByTestId('conversion-note').waitFor();
    await shot('f2-convert-to-audio-note');
    await page.getByRole('button', { name: 'Save Conv UI' }).click();
    await page.getByText(/Recording as Audio from the next hour/i).waitFor({ timeout: 40000 });
    pass('UI: video->audio accepted, notice shown');
    await page.waitForTimeout(800);
    check((await rowOf('Conv UI').locator('[data-testid="stream-type"]').innerText()) === 'Audio', 'Conv UI row is Audio again');
    await shot('f2-convert-back-audio');
    // Health tab / pickers: the companion does not show twice
    await page.goto(`${BASE}/`);
    await page.waitForSelector('#stringSelector');
    const opts = await page.locator('#stringSelector option').allInnerTexts();
    info(`player station picker: ${JSON.stringify(opts)}`);
    check(!opts.some((o) => /-audio|Audio version/i.test(o)), 'station picker has no companion entries');
    check(opts.filter((o) => o === 'Conv A2V').length === 1, 'converted stream appears once in the picker');
    await shot('f1-player-picker');
}

async function loadHour(stream, date, hour) {
    await page.goto(`${BASE}/`);
    await page.waitForSelector('#stringSelector');
    await page.selectOption('#stringSelector', { label: stream });
    await page.locator('#dateSelector').click();
    const [yy, mm, dd] = date.split('-').map(Number);
    const dayLabel = `${dd} ${new Date(yy, mm - 1, dd).toLocaleString('en-GB', { month: 'long' })} ${yy}`;
    await page.locator(`button[aria-label="${dayLabel}"]:not([data-disabled])`).first().click();
    await page.waitForFunction((h) => [...document.querySelectorAll('#hourSelector option')].some((o) => o.value === h), hour, { timeout: 15000 });
    await page.selectOption('#hourSelector', hour);
    await page.locator('#load').click();
    await page.waitForSelector('#mediaModeToggle', { timeout: 30000 });
    await page.waitForTimeout(1500);
}
const clickMode = (m) => page.locator(`#mediaModeToggle label[for$="-${m}"]`).click();
const vid = () => page.evaluate(() => { const v = document.querySelector('#videoPlayer'); return { t: v.currentTime, d: v.duration, paused: v.paused, rate: v.playbackRate }; });
const aud = () => page.evaluate(() => { const a = window.__audios.find((x) => x.src); return a ? { t: a.currentTime, paused: a.paused, rate: a.playbackRate } : null; });

async function player() {
    const [date, hour] = [process.env.PDATE || '2026-12-22', process.env.PHOUR || '20'];
    await loadHour(process.env.PSTREAM || 'Conv V2A', date, hour);
    await page.waitForFunction(() => { const r = [...document.querySelectorAll('#mediaModeToggle input[type=radio]')].find((i) => i.value === 'video'); return r && !r.disabled; }, null, { timeout: 30000 });
    pass('Video option enabled for the hour that has video');
    await shot('f4-01-audio-mode');
    const audioControls = await page.evaluate(() => [...document.querySelectorAll('.skip-button, #playPauseButton, #createStartButton, #createEndButton, #deleteRegionButton, #playRegionButton, #downloadRegionButton')].map((e) => e.id || e.dataset.value));
    info(`audio-mode controls: ${JSON.stringify(audioControls)}`);
    await clickMode('video');
    await page.waitForFunction(() => { const v = document.querySelector('#videoPlayer'); return v && getComputedStyle(v).display !== 'none' && v.readyState >= 2; }, null, { timeout: 30000 });
    await page.evaluate(() => document.querySelector('#videoPlayer').pause());
    await page.waitForTimeout(300);
    await shot('f4-02-video-mode');
    // visibility + enabled state of every control in video mode
    const skipBtns = page.locator('.skip-button');
    check((await skipBtns.count()) === 6, 'six skip buttons still exist in video mode');
    let allOk = true;
    for (let i = 0; i < 6; i += 1) if (!(await skipBtns.nth(i).isVisible()) || !(await skipBtns.nth(i).isEnabled())) allOk = false;
    check(allOk, 'all skip buttons are visible and enabled in video mode');
    check(await page.locator('#playPauseButton').isEnabled(), 'play/pause button visible and enabled in video mode');
    const sel = ['#createStartButton', '#createEndButton', '#deleteRegionButton', '#playRegionButton', '#downloadRegionButton'];
    const dis = [];
    for (const id of sel) dis.push(await page.locator(id).isDisabled());
    check(dis.every(Boolean), `selection tools visible but disabled in video mode (${sel.length} buttons)`);
    await page.locator('#createStartButton').hover({ force: true });
    await page.waitForTimeout(500);
    check(await page.getByText('Not available in video mode').first().isVisible().catch(() => false), 'tooltip "Not available in video mode" shown on the disabled tools');
    await shot('f4-03-disabled-tooltip');
    // skip steps with a paused video: exact deltas
    const setT = (t) => page.evaluate((x) => { document.querySelector('#videoPlayer').currentTime = x; }, t);
    const seeked = () => page.waitForTimeout(500);
    const dur = (await vid()).d;
    info(`video duration ${dur.toFixed(2)} s`);
    await setT(25); await seeked();
    for (const [lbl, val] of [['+10s', 10], ['-10s', -10], ['+1s', 1], ['-1s', -1]]) {
        const b = await vid();
        await page.locator(`.skip-button[data-value="${val}"]`).click();
        await seeked();
        const a = await vid();
        check(Math.abs(a.t - b.t - val) < 0.15, `${lbl}: video.currentTime ${b.t.toFixed(2)} -> ${a.t.toFixed(2)} (delta ${(a.t - b.t).toFixed(2)}, expected ${val})`);
        check(a.paused === b.paused, `${lbl}: play state kept (paused=${a.paused})`);
    }
    await page.locator('.skip-button[data-value="-60"]').click(); await seeked();
    { const z = (await vid()).t; check(z < 0.1, `-1m from 25 s clamps to the start (currentTime ${z})`); }
    await page.locator('.skip-button[data-value="60"]').click(); await seeked();
    check(Math.abs((await vid()).t - Math.min(60, dur)) < 0.15, `+1m from 0 jumps to ${(await vid()).t.toFixed(2)} s (duration ${dur.toFixed(2)} => clamp)`);
    await page.locator('.skip-button[data-value="60"]').click(); await seeked();
    check(Math.abs((await vid()).t - dur) < 0.15, '+1m at the end clamps to duration (no hour change, same as audio mode)');
    // the +10 min step of the task text: the UI offers -1m/+1m as the biggest step; both clamp in a 60 s hour
    // playing, rate 1.5, skip keeps both
    await setT(10); await seeked();
    await page.evaluate(() => { const v = document.querySelector('#videoPlayer'); v.playbackRate = 1.5; });
    await page.locator('#playPauseButton').click();
    await page.waitForTimeout(600);
    let p = await vid();
    check(p.paused === false, 'play/pause button starts the video in video mode');
    await shot('f4-04-video-playing');
    const t0 = (await vid()).t;
    await page.locator('.skip-button[data-value="10"]').click();
    await page.waitForTimeout(150);
    const p2 = await vid();
    check(p2.t - t0 > 9.5 && p2.t - t0 < 11.5, `+10s while playing: ${t0.toFixed(2)} -> ${p2.t.toFixed(2)}`);
    check(p2.paused === false && p2.rate === 1.5, `playing + rate ${p2.rate} kept after the skip`);
    await page.locator('#playPauseButton').click();
    await page.waitForTimeout(400);
    check((await vid()).paused === true, 'play/pause button pauses the video');
    // shared position: skip, switch back, audio lands on the same position
    await setT(20); await seeked();
    await page.locator('.skip-button[data-value="10"]').click(); await seeked();
    const vt = (await vid()).t;
    const offMs = Number(process.env.AVOFFSET_MS || 11);
    await clickMode('audio');
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#videoPlayer')).display === 'none', null, { timeout: 15000 });
    await page.waitForTimeout(1200);
    const at = await aud();
    const d = Math.abs(at.t - (vt - offMs / 1000));
    check(d < 0.1, `switch back: video ${vt.toFixed(3)} s -> audio ${at.t.toFixed(3)} s (av_offset ${offMs} ms), |diff| ${d.toFixed(3)} s < 0.1`);
    await shot('f4-05-back-to-audio');
    // audio-mode skip still works and then switching to video follows
    const ab = await aud();
    await page.locator('.skip-button[data-value="-10"]').click(); await page.waitForTimeout(500);
    const aa = await aud();
    check(Math.abs(aa.t - ab.t + 10) < 0.2, `audio mode -10s still works (${ab.t.toFixed(2)} -> ${aa.t.toFixed(2)})`);
    await clickMode('video');
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#videoPlayer')).display !== 'none', null, { timeout: 15000 });
    await page.waitForTimeout(1200);
    const vv = await vid();
    check(Math.abs(vv.t - (aa.t + offMs / 1000)) < 0.15 || Math.abs(vv.t - (aa.t + offMs / 1000)) < 1.5 && !vv.paused, `video follows the audio position: ${aa.t.toFixed(2)} -> ${vv.t.toFixed(2)}`);
}

async function mixed() {
    // Run after the hour rollover: Conv V2A has a video hour (20) and an audio-only hour (21), Conv A2V the reverse.
    const stamp = process.env.PDATE || '2026-12-22';
    for (const [stream, hours] of [['Conv V2A', ['20', '21']], ['Conv A2V', ['20', '21']]]) {
        for (const hour of hours) {
            await loadHour(stream, stamp, hour);
            const state = await page.evaluate(() => { const r = [...document.querySelectorAll('#mediaModeToggle input[type=radio]')].find((i) => i.value === 'video'); return r ? { disabled: r.disabled } : null; });
            info(`${stream} ${hour}h: video option ${JSON.stringify(state)}`);
            await shot(`mixed-${stream.replace(/\W/g, '').toLowerCase()}-${hour}`);
            fs.appendFileSync(path.join(EVIDENCE, 'mixed-history.txt'), `${stream} ${stamp} ${hour}h: video toggle ${JSON.stringify(state)}\n`);
        }
    }
}
const phases = { streams, player, mixed };
if (!phases[phase]) { console.error(`usage: ${Object.keys(phases).join(' | ')}`); process.exit(2); }
try { await phases[phase](); } catch (e) { fail(`exception: ${e.message.split('\n')[0]}`); await shot(`error-${phase}`).catch(() => {}); }
await browser.close();
console.log(`${phase}: ${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
