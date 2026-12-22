#!/usr/bin/env node
// Browser helper of scripts/e2e-video-mp4.mjs. TEST ONLY (isolated stack asl-videotest-mp4).
//
//   default mode     ASL_BROWSER_JOBS=[{name,url,expect,endAt?}] : loads each URL in a <video>
//                    element of the app origin (nginx), prints "RESULT {json}" per job.
//                    ASL_BROWSER_MOBILE=1: Pixel-like Android Chrome emulation (touch, UA).
//   ASL_BROWSER_MODE=ui-hours  selects the stream and each {date,hour} in the real UI and
//                    plays the video of that hour.
// Needs playwright-core (NODE_PATH) and the system Chromium (Playwright's bundled one
// cannot decode H.264).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const BASE = process.env.BASE;
if (!BASE || !/^http:\/\/127\.0\.0\.1:\d+$/.test(BASE)) { console.error('BASE must be the isolated stack'); process.exit(2); }
const { chromium } = require('playwright-core');
const CHROMIUM = process.env.CHROMIUM_PATH || '/snap/bin/chromium';
const MOBILE = process.env.ASL_BROWSER_MOBILE === '1';
const UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';
const browser = await chromium.launch({ executablePath: CHROMIUM, headless: true, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
const ctx = await browser.newContext(MOBILE
    ? { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true, userAgent: UA }
    : { viewport: { width: 1400, height: 900 } });
const page = await ctx.newPage();
const out = (o) => console.log(`RESULT ${JSON.stringify(o)}`);

if (process.env.ASL_BROWSER_MODE === 'ui-hours') {
    const hours = JSON.parse(process.env.ASL_UI_HOURS);
    const shots = path.join(process.env.ASL_EVIDENCE_DIR || '/tmp', 'screens');
    fs.mkdirSync(shots, { recursive: true });
    for (const h of hours) {
        const name = `UI hour ${h.label} (${h.date} ${h.hour})`;
        try {
            await page.goto(BASE);
            await page.waitForSelector('#stringSelector');
            await page.selectOption('#stringSelector', { label: process.env.ASL_UI_STREAM });
            await page.locator('#dateSelector').click();
            const [yy, mm, dd] = h.date.split('-').map(Number);
            const dayLabel = `${dd} ${new Date(yy, mm - 1, dd).toLocaleString('en-GB', { month: 'long' })} ${yy}`;
            await page.locator(`button[aria-label="${dayLabel}"]:not([data-disabled])`).first().click();
            await page.waitForFunction((x) => [...document.querySelectorAll('#hourSelector option')].some((o) => o.value === x), h.hour, { timeout: 15000 });
            const options = await page.evaluate(() => [...document.querySelectorAll('#hourSelector option')].map((o) => o.value));
            await page.selectOption('#hourSelector', h.hour);
            await page.locator('#load').click();
            await page.waitForSelector('#mediaModeToggle', { timeout: 30000 });
            await page.waitForFunction(() => {
                const r = [...document.querySelectorAll('#mediaModeToggle input[type=radio]')].find((i) => i.value === 'video');
                return r && !r.disabled;
            }, null, { timeout: 30000 });
            await page.locator('#mediaModeToggle label[for$="-video"]').click();
            await page.waitForFunction(() => { const v = document.querySelector('#videoPlayer'); return v && getComputedStyle(v).display !== 'none'; }, null, { timeout: 15000 });
            await page.evaluate(() => { const v = document.querySelector('#videoPlayer'); v.muted = true; return v.play().catch(() => {}); });
            await page.waitForTimeout(1500);
            const t1 = await page.evaluate(() => document.querySelector('#videoPlayer').currentTime);
            await page.waitForTimeout(2000);
            const v = await page.evaluate(() => { const e = document.querySelector('#videoPlayer'); return { t: e.currentTime, rs: e.readyState, w: e.videoWidth, err: e.error && e.error.code, src: e.currentSrc.replace(location.origin, '') }; });
            await page.screenshot({ path: path.join(shots, `ui-hour-${h.label}.png`), fullPage: true });
            out({ name, ok: v.t > t1 + 1 && v.w > 0 && !v.err, detail: { hoursListed: options, ...v, t1 } });
        } catch (e) {
            out({ name, ok: false, detail: { error: String(e.message).slice(0, 300) } });
        }
    }
    await browser.close();
    process.exit(0);
}

const jobs = JSON.parse(process.env.ASL_BROWSER_JOBS || '[]');
await page.goto(BASE);
const canPlay = await page.evaluate(() => {
    const v = document.createElement('video');
    return {
        mp4: v.canPlayType('video/mp4; codecs="avc1.640028, mp4a.40.2"'),
        mp4Main: v.canPlayType('video/mp4; codecs="avc1.4d402a, mp4a.40.2"'),
        hev1: v.canPlayType('video/mp4; codecs="hev1.1.6.L93.B0, mp4a.40.2"'),
        hvc1: v.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0, mp4a.40.2"'),
        mkv: v.canPlayType('video/x-matroska; codecs="avc1.640028, mp4a.40.2"'),
        mpeg2: v.canPlayType('video/mpeg'),
        ua: navigator.userAgent, touch: navigator.maxTouchPoints, w: innerWidth, h: innerHeight,
    };
});
console.log(`INFO: canPlayType ${JSON.stringify(canPlay)}`);
for (const j of jobs) {
    const r = await page.evaluate(async ({ url, endAt }) => {
        const v = document.createElement('video');
        v.muted = true; v.playsInline = true; v.preload = 'auto'; v.controls = true;
        document.body.appendChild(v);
        v.src = url;
        const settle = (ev, ms) => new Promise((res) => { let done = false; const f = (e) => { if (!done) { done = true; res(e && e.type); } }; ev.forEach((n) => v.addEventListener(n, f, { once: true })); setTimeout(() => f({ type: 'timeout' }), ms); });
        const first = await settle(['loadeddata', 'error'], 25000);
        const o = { loaded: first, error: v.error ? { code: v.error.code, message: v.error.message } : null, duration: v.duration, w: v.videoWidth, h: v.videoHeight };
        if (v.error) return { ...o, readyState: v.readyState, currentTime: v.currentTime };
        await v.play().catch((e) => { o.playError = String(e.message); });
        const t0 = v.currentTime;
        await new Promise((r) => setTimeout(r, 3000));
        o.advanced = v.currentTime - t0;
        if (endAt) {
            // play up to the cut: seek near the end of a killed file and let it run out
            v.currentTime = Math.max(0, endAt - 4);
            await new Promise((r) => setTimeout(r, 500));
            await v.play().catch(() => {});
            const e = await settle(['ended', 'error'], 12000);
            o.tail = { event: e, currentTime: v.currentTime, ended: v.ended };
        }
        o.readyState = v.readyState; o.currentTime = v.currentTime; o.paused = v.paused;
        o.error = v.error ? { code: v.error.code, message: v.error.message } : null;
        return o;
    }, { url: j.url, endAt: j.endAt || 0 });
    const ok = !r.error && r.advanced > 1 && r.readyState >= 2 && (!j.endAt || (r.tail && (r.tail.ended || r.tail.currentTime > j.endAt - 1.5)));
    out({ name: j.name, expect: j.expect, ok: j.expect === 'play' ? ok : true, playable: ok, canPlayMp4: canPlay.mp4, canPlay, mobileUa: /Android/.test(canPlay.ua) === MOBILE, ...r });
}
await browser.close();
