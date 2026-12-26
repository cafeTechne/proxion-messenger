// Capture PWA manifest screenshots (desktop wide and mobile narrow) showing a
// real room conversation with natural display names and unmasked chrome.
//
//   PROXION_CHROME=/path/to/chrome node web/scripts/capture-manifest-screenshots.mjs
//
// Writes:
//   web/screenshots/desktop-room.png   1280x800  (form_factor: wide)
//   web/screenshots/mobile-room.png    780x1688  (form_factor: narrow, 390x844 @ 2x)

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import './smoke-applock-hook.mjs';
import { smokeGateway } from './gw-harness.mjs';

const WEB = resolve(fileURLToPath(new URL('..', import.meta.url)));
const OUT_DIR = join(WEB, 'screenshots');
const CHROME = [
  process.env.PROXION_CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean).find((p) => p && existsSync(p));
if (!CHROME) {
  console.error('No Chrome/Edge found; set PROXION_CHROME.');
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const FREEZE_CSS =
  '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }' +
  '#history-skeleton, #nat-warning-banner, #toast-container { display: none !important; }' +
  '#typing-indicator { visibility: hidden !important; }';

async function openClient(browser, url, name) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.error(`  [${name}] pageerror: ${e.message}`));
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
  await page.evaluateOnNewDocument((n) => {
    try {
      localStorage.setItem('proxion_display_name', n);
      localStorage.setItem('proxion_pod_setup_skipped', '1');
    } catch { /* storage off */ }
  }, name);
  await page.goto(url, { waitUntil: 'load', timeout: 20000 });
  await page.waitForFunction(() => document.querySelector('.dot')?.classList.contains('online'), { timeout: 20000 });
  return page;
}

const click = (page, sel) => page.evaluate((s) => {
  const el = document.querySelector(s);
  if (!el) throw new Error(`missing ${s}`);
  el.click();
}, sel);

const shown = (page, id) => page.waitForFunction((i) => {
  const e = document.getElementById(i);
  return e && getComputedStyle(e).display !== 'none';
}, { timeout: 10000 }, id);

async function send(page, text) {
  await page.focus('#message-input');
  await page.evaluate((t) => {
    const i = document.getElementById('message-input');
    i.value = t;
    i.dispatchEvent(new Event('input', { bubbles: true }));
  }, text);
  await page.keyboard.press('Enter');
  const needle = text.split('\n')[0].replace(/[*`]/g, '');
  await page.waitForFunction((n) => document.getElementById('message-feed')?.textContent.includes(n), { timeout: 10000 }, needle);
}

async function createRoom(page, name) {
  await click(page, '#create-room-btn');
  await shown(page, 'room-create-modal');
  await page.evaluate(() => { document.getElementById('room-name-input').value = ''; });
  await page.type('#room-name-input', name);
  await click(page, '#room-create-submit');
  await shown(page, 'room-invite-result');
  const link = await page.evaluate(() => document.getElementById('room-invite-url').textContent.trim());
  await click(page, '#room-create-done-btn');
  await page.waitForFunction((n) => (document.getElementById('chat-header-name')?.textContent || '').includes(n), { timeout: 10000 }, name);
  return link;
}

let gw = null;
let browser = null;
try {
  gw = await smokeGateway();
  browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--ignore-certificate-errors', '--no-sandbox', '--disable-gpu', '--force-color-profile=srgb', '--font-render-hinting=none'],
  });

  const maya = await openClient(browser, gw.url, 'Maya');
  const sam = await openClient(browser, gw.url, 'Sam');
  await maya.addStyleTag({ content: FREEZE_CSS });
  await sleep(600);

  // Create a second room first so the sidebar looks populated.
  await createRoom(maya, 'design-notes');
  await send(maya, 'Shared the updated icons in the repo.');
  await sleep(200);

  const invite = await createRoom(maya, 'weekend-hike');
  await click(sam, '#join-room-btn');
  await shown(sam, 'join-room-modal');
  await sam.evaluate(() => { document.getElementById('join-room-input').value = ''; });
  await sam.type('#join-room-input', invite);
  await click(sam, '#join-room-submit-btn');
  await sam.waitForFunction(() => /weekend-hike/.test(document.getElementById('chat-header-name')?.textContent || ''), { timeout: 15000 });
  await maya.waitForFunction(() => /2 members/.test(document.getElementById('chat-header-subtitle')?.textContent || ''), { timeout: 15000 });

  await send(maya, 'Morning! Are we still on for the ridge trail on Saturday?');
  await sam.waitForFunction(() => document.getElementById('message-feed')?.textContent.includes('ridge trail'), { timeout: 10000 });

  await send(sam, 'Yes, forecast looks clear until late afternoon. I can bring the camp stove and coffee.');
  await maya.waitForFunction(() => document.getElementById('message-feed')?.textContent.includes('camp stove'), { timeout: 10000 });

  await send(maya, 'Packing list so far:\n- rain shells\n- extra water filter\n- headlamps and spare batteries');
  await sam.waitForFunction(() => document.getElementById('message-feed')?.textContent.includes('spare batteries'), { timeout: 10000 });

  await send(sam, 'Great, I will grab trail snacks on the way. Meet at the north trailhead at 08:30?');
  await maya.waitForFunction(() => document.getElementById('message-feed')?.textContent.includes('north trailhead'), { timeout: 10000 });

  await send(maya, '08:30 works. See you there.');
  await sleep(800);

  mkdirSync(OUT_DIR, { recursive: true });
  await maya.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);

  // Desktop wide screenshot (1280x800).
  await maya.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
  await maya.evaluate(() => { document.activeElement?.blur?.(); });
  await maya.mouse.move(1279, 799);
  await sleep(300);
  const wideBuf = await maya.screenshot();
  writeFileSync(join(OUT_DIR, 'desktop-room.png'), wideBuf);
  console.log('Wrote web/screenshots/desktop-room.png (1280x800)');

  // Mobile narrow screenshot (390x844 CSS px at 2x -> 780x1688 px).
  await maya.setViewport({ width: 390, height: 844, deviceScaleFactor: 2 });
  await maya.evaluate(() => {
    document.getElementById('sidebar')?.classList.remove('open', 'mobile-open');
    document.getElementById('members-panel')?.classList.remove('open', 'mobile-open');
    document.activeElement?.blur?.();
  });
  await maya.mouse.move(389, 843);
  await sleep(300);
  const narrowBuf = await maya.screenshot();
  writeFileSync(join(OUT_DIR, 'mobile-room.png'), narrowBuf);
  console.log('Wrote web/screenshots/mobile-room.png (780x1688)');
} finally {
  if (browser) await browser.close();
  if (gw) await gw.stop();
}
