// Phone and tablet layout smoke: a regression gate for the single-gateway app
// on touch viewports (iPhone-like 390x844, iPad-like 768x1024) plus a check
// that the desktop breakpoint still switches at 769.
//
// Asserts: no horizontal overflow (sidebar open, closed, settings open), the
// sidebar is an off-canvas drawer on phones, the composer and header controls
// stay inside the viewport, a room can be created and a message sent by touch,
// and every visible header/composer/sidebar control meets the minimum hit area.
//
//   node web/smoke_mobile.mjs     (spawns its own gateway; needs python + chrome)
//
// Exit 0 = every assertion held, non-zero = one failed.
import { existsSync } from 'fs';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { smokeGateway } from './scripts/gw-harness.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';

// Minimum hit area in CSS px for header, composer and sidebar controls.
// WCAG 2.5.5 target size on coarse-pointer viewports.
const MIN_TARGET = 44;

const CHROME = [
  process.env.PROXION_CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
].filter(Boolean).find((p) => existsSync(p));
if (!CHROME) skipSmoke('Chrome unavailable; set PROXION_CHROME.');

let step = 'init';
const failures = [];
const fail = (m) => { console.error(`  ✗ [${step}] ${m}`); failures.push(`[${step}] ${m}`); };
const check = (ok, m) => { if (!ok) fail(m); };
const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms)); // CSS transition only
const until = (p, fn, arg, ms = 8000) => p.waitForFunction(fn, { timeout: ms }, arg).then(() => true, () => false);

const overflow = (p) => p.evaluate(() => ({
  scrollWidth: document.documentElement.scrollWidth,
  bodyScrollWidth: document.body.scrollWidth,
  innerWidth: window.innerWidth,
}));
async function noOverflow(p, label) {
  const o = await overflow(p);
  check(o.scrollWidth <= o.innerWidth, `${label}: horizontal overflow, scrollWidth ${o.scrollWidth} > innerWidth ${o.innerWidth}`);
}
const rectOf = (p, sel) => p.evaluate((s) => {
  const e = document.querySelector(s);
  if (!e) return null;
  const r = e.getBoundingClientRect();
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height,
    iw: window.innerWidth, ih: window.innerHeight };
}, sel);
const insideViewport = (r) => r && r.left >= -0.5 && r.top >= -0.5 && r.right <= r.iw + 0.5 && r.bottom <= r.ih + 0.5 && r.w > 0 && r.h > 0;
const sidebarOpen = (p) => p.evaluate(() => {
  const r = document.getElementById('sidebar').getBoundingClientRect();
  return document.getElementById('sidebar').classList.contains('active') && r.right > 0 && r.left >= -1;
});
// Visible controls in the given roots, with hit boxes under MIN_TARGET.
const smallTargets = (p, roots, min) => p.evaluate((rs, m) => {
  const out = [];
  const seen = new Set();
  for (const root of rs) {
    for (const el of document.querySelectorAll(`${root} button, ${root} a[href], ${root} [role="button"]`)) {
      if (seen.has(el)) continue; seen.add(el);
      if (!el.getClientRects().length) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.pointerEvents === 'none') continue;
      if (el.closest('[hidden], [inert], [aria-hidden="true"]')) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) continue; // parked off-canvas
      if (r.width < m - 0.5 || r.height < m - 0.5) {
        const name = el.id ? `#${el.id}` : `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : ''}`;
        out.push(`${root} ${name} ${Math.round(r.width * 10) / 10}x${Math.round(r.height * 10) / 10}`);
      }
    }
  }
  return out;
}, roots, min);

// Headless Chromium has no on-screen keyboard, so a phone page gets a
// controllable stand-in for window.visualViewport (a replaceable attribute).
// The smoke shrinks it the way a keyboard would and checks the real layout.
function fakeVisualViewport() {
  const vv = new EventTarget();
  vv.offsetTop = 0; vv.offsetLeft = 0; vv.pageTop = 0; vv.pageLeft = 0; vv.scale = 1;
  Object.defineProperty(vv, 'width', { get: () => innerWidth });
  let height = null;
  Object.defineProperty(vv, 'height', { get: () => (height == null ? innerHeight : height) });
  vv.setKeyboard = (px) => { height = px == null ? null : innerHeight - px; vv.dispatchEvent(new Event('resize')); };
  Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
}

async function openPage(browser, url, viewport, name, { fakeKeyboard = false } = {}) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  page._errs = [];
  page.on('pageerror', (e) => page._errs.push(`${name}: ${e.message}`));
  await page.setViewport(viewport);
  if (fakeKeyboard) await page.evaluateOnNewDocument(fakeVisualViewport);
  await page.evaluateOnNewDocument((n) => {
    localStorage.setItem('proxion_display_name', n);
    localStorage.setItem('proxion_pod_setup_skipped', '1');
  }, name);
  await page.goto(url, { waitUntil: 'load', timeout: 20000 });
  check(await until(page, () => document.querySelector('.dot')?.classList.contains('online'), null, 15000), `${name}: gateway never reached online`);
  return page;
}

// Create a room and send a message by touch/keyboard like a phone user.
async function createRoomAndSend(page, room, msg) {
  if (!(await sidebarOpen(page)) && (await rectOf(page, '#menu-toggle'))?.w > 0 &&
      await page.evaluate(() => getComputedStyle(document.getElementById('menu-toggle')).display !== 'none')) {
    await page.tap('#menu-toggle');
    await until(page, () => document.getElementById('sidebar').classList.contains('active'));
    await settle();
  }
  await page.tap('#create-room-btn');
  check(await until(page, () => getComputedStyle(document.getElementById('room-create-modal')).display !== 'none'), 'room create dialog did not open');
  await page.tap('#room-name-input');
  await page.type('#room-name-input', room);
  await page.evaluate(() => { document.getElementById('room-e2e-toggle').checked = false; });
  await page.tap('#room-create-submit');
  check(await until(page, (n) => [...document.querySelectorAll('#room-list li')].some((l) => l.textContent.includes(n)), room, 10000), `room ${room} never listed`);
  await page.evaluate(() => document.getElementById('room-create-done-btn')?.click());
  await until(page, () => getComputedStyle(document.getElementById('room-create-modal')).display === 'none');
  // Open the room from the list (closes the drawer on phones).
  await page.evaluate((n) => [...document.querySelectorAll('#room-list li')].find((l) => l.textContent.includes(n))?.click(), room);
  check(await until(page, (n) => document.getElementById('chat-header-name')?.textContent.includes(n), room), 'room header never showed the room name');
  await settle();
  await page.tap('#message-input');
  await page.type('#message-input', msg);
  // On touch, Enter inserts a newline by design; the Send button submits.
  await page.tap('#message-form button[type="submit"]');
  check(await until(page, (t) => document.getElementById('message-feed')?.textContent.includes(t), msg, 10000), 'sent message never rendered in the feed');
}

const gw = await smokeGateway();
const browser = await puppeteer.launch({
  executablePath: CHROME, headless: 'new',
  args: ['--ignore-certificate-errors', '--no-sandbox', '--disable-gpu'],
});
const allErrs = [];
try {
  const phone = { width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true };
  const tablet = { width: 768, height: 1024, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

  // ---- phone ----
  step = 'phone-load';
  const p = await openPage(browser, gw.url, phone, 'Phone', { fakeKeyboard: true });
  allErrs.push(p);
  await noOverflow(p, 'phone, welcome screen, sidebar closed');

  step = 'phone-create-and-send';
  const ROOM = 'mob-' + Math.random().toString(36).slice(2, 7);
  const MSG = 'hi-' + Math.random().toString(36).slice(2, 7);
  await createRoomAndSend(p, ROOM, MSG);

  step = 'phone-drawer';
  check(!(await sidebarOpen(p)), 'sidebar should be closed once a conversation is open');
  await noOverflow(p, 'phone, sidebar closed');
  const toggle = await rectOf(p, '#menu-toggle');
  check(insideViewport(toggle), `#menu-toggle outside viewport: ${JSON.stringify(toggle)}`);
  await p.tap('#menu-toggle');
  check(await until(p, () => document.getElementById('sidebar').classList.contains('active')), 'menu toggle did not open the drawer');
  await settle();
  check(await sidebarOpen(p), 'sidebar not on screen after opening');
  await noOverflow(p, 'phone, sidebar open');
  const sb = await rectOf(p, '#sidebar');
  check(insideViewport(sb), `open sidebar not inside viewport: ${JSON.stringify(sb)}`);

  step = 'phone-targets';
  const sbSmall = await smallTargets(p, ['#sidebar'], MIN_TARGET);
  check(sbSmall.length === 0, `sidebar controls under ${MIN_TARGET}px: ${sbSmall.join('; ')}`);

  step = 'phone-drawer-close';
  // The overlay is the drawer's close control: tap the exposed strip to its right.
  await p.touchscreen.tap(phone.width - 20, Math.round(phone.height / 2));
  check(await until(p, () => !document.getElementById('sidebar').classList.contains('active')), 'tapping the overlay did not close the drawer');
  await settle();
  // Escape: reopen then press Escape.
  await p.tap('#menu-toggle');
  await until(p, () => document.getElementById('sidebar').classList.contains('active'));
  await settle();
  await p.keyboard.press('Escape');
  check(await until(p, () => !document.getElementById('sidebar').classList.contains('active'), null, 1500), 'Escape did not close the sidebar drawer');
  check(await p.evaluate(() => document.activeElement && document.activeElement.id === 'menu-toggle'), 'Escape did not return focus to #menu-toggle');
  await settle();

  step = 'hidden-elements';
  // An author display rule (e.g. .btn) outranks the UA [hidden] rule; nothing
  // marked hidden may still render.
  const shown = await p.evaluate(() => [...document.querySelectorAll('[hidden]')]
    .filter((e) => getComputedStyle(e).display !== 'none').map((e) => e.id || e.className));
  check(shown.length === 0, `elements marked hidden still render: ${shown.join(', ')}`);

  step = 'phone-composer';
  await p.tap('#message-input');
  const form = await rectOf(p, '#message-form');
  check(insideViewport(form), `#message-form not fully inside viewport: ${JSON.stringify(form)}`);
  const covered = await p.evaluate(() => {
    const f = document.getElementById('message-form').getBoundingClientRect();
    const pts = [[f.left + 8, f.top + f.height / 2], [f.right - 8, f.top + f.height / 2], [f.left + f.width / 2, f.top + f.height / 2]];
    const bad = [];
    for (const [x, y] of pts) {
      const el = document.elementFromPoint(x, y);
      if (!el || !el.closest('#message-form')) bad.push(`${Math.round(x)},${Math.round(y)} -> ${el ? (el.id || el.tagName) : 'null'}`);
    }
    return bad;
  });
  check(covered.length === 0, `composer is covered at: ${covered.join('; ')}`);
  const hdr = await p.evaluate(() => [...document.querySelectorAll('#chat-header button, #chat-header a[href]')]
    .filter((e) => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden')
    .map((e) => { const r = e.getBoundingClientRect(); return { id: e.id || e.className, left: r.left, right: r.right, top: r.top, bottom: r.bottom, iw: innerWidth, ih: innerHeight, w: r.width, h: r.height }; }));
  const hdrOut = hdr.filter((r) => !insideViewport(r));
  check(hdr.length > 0, 'no visible header controls found');
  check(hdrOut.length === 0, `header controls outside viewport: ${JSON.stringify(hdrOut)}`);
  await noOverflow(p, 'phone, composer focused');

  const hdrSmall = await smallTargets(p, ['#chat-header', '#message-form'], MIN_TARGET);
  check(hdrSmall.length === 0, `header/composer controls under ${MIN_TARGET}px: ${hdrSmall.join('; ')}`);

  step = 'phone-keyboard';
  // A keyboard covering everything below 336px: the composer must sit fully
  // inside the visible part, and go back down when the keyboard closes.
  const VISIBLE = 336;
  await p.evaluate((h) => visualViewport.setKeyboard(innerHeight - h), VISIBLE);
  check(await until(p, (h) => {
    const f = document.getElementById('message-form').getBoundingClientRect();
    return f.top >= 0 && f.bottom <= h + 0.5;
  }, VISIBLE, 3000), `composer not inside the ${VISIBLE}px visible viewport: ${JSON.stringify(await rectOf(p, '#message-form'))}`);
  const kbCovered = await p.evaluate(() => {
    const f = document.getElementById('message-form').getBoundingClientRect();
    const el = document.elementFromPoint(f.left + f.width / 2, f.top + f.height / 2);
    return el && el.closest('#message-form') ? null : (el ? (el.id || el.tagName) : 'null');
  });
  check(kbCovered === null, `composer covered with the keyboard open by ${kbCovered}`);
  check(await p.evaluate(() => document.activeElement && document.activeElement.id === 'message-input'), 'composer lost focus when the keyboard opened');
  await noOverflow(p, 'phone, keyboard open');
  await p.evaluate(() => visualViewport.setKeyboard(null));
  check(await until(p, () => document.getElementById('message-form').getBoundingClientRect().bottom > innerHeight - 120, null, 3000),
    `composer did not return to the bottom after the keyboard closed: ${JSON.stringify(await rectOf(p, '#message-form'))}`);

  step = 'phone-settings';
  await p.tap('#menu-toggle');
  await until(p, () => document.getElementById('sidebar').classList.contains('active'));
  await settle();
  await p.tap('#settings-btn');
  check(await until(p, () => getComputedStyle(document.getElementById('settings-modal')).display !== 'none'), 'settings modal did not open');
  await settle();
  await noOverflow(p, 'phone, settings open');
  const sm = await rectOf(p, '#settings-modal');
  check(sm && sm.w <= sm.iw + 0.5, `settings modal wider than viewport: ${JSON.stringify(sm)}`);
  await p.keyboard.press('Escape');
  await until(p, () => getComputedStyle(document.getElementById('settings-modal')).display === 'none');

  step = 'phone-rtl-codes';
  // Verify safety numbers, recovery codes, key-backup codes, and fingerprints
  // render LTR-isolated, never split mid-group, and keep LTR group order at
  // 390px in both en (LTR) and ar (RTL).
  for (const [locale, dir] of [['en', 'ltr'], ['ar', 'rtl']]) {
    const res = await p.evaluate((loc, d) => {
      document.documentElement.lang = loc;
      document.documentElement.dir = d;
      const checkElement = (el, text, sepRe) => {
        el.textContent = text;
        const cs = getComputedStyle(el);
        const textNode = el.firstChild;
        const issues = [];
        if (cs.direction !== 'ltr') issues.push(`direction=${cs.direction}`);
        if (cs.unicodeBidi !== 'isolate') issues.push(`unicodeBidi=${cs.unicodeBidi}`);
        const groups = [];
        let idx = 0;
        for (const part of text.split(sepRe)) {
          const start = text.indexOf(part, idx);
          idx = start + part.length;
          const range = document.createRange();
          range.setStart(textNode, start);
          range.setEnd(textNode, start + part.length);
          const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
          if (rects.length !== 1) issues.push(`group "${part}" split into ${rects.length} lines`);
          if (rects.length) groups.push({ part, left: rects[0].left, top: rects[0].top });
        }
        for (let i = 1; i < groups.length; i++) {
          const prev = groups[i - 1], cur = groups[i];
          const sameLine = Math.abs(cur.top - prev.top) < 4;
          if (sameLine ? cur.left <= prev.left : cur.top < prev.top) {
            issues.push(`out of LTR order between "${prev.part}" and "${cur.part}"`);
          }
        }
        return issues;
      };

      const out = {};
      // Safety number
      const verifyModal = document.getElementById('e2e-verify-modal');
      verifyModal.style.display = 'flex';
      out.safetyNumber = checkElement(
        document.getElementById('e2e-modal-safety-number'),
        '73103 23927 40555 73500 90737 18359',
        / /,
      );
      verifyModal.style.display = 'none';

      // Recovery code
      const recModal = document.getElementById('recovery-kit-modal');
      recModal.style.display = 'flex';
      out.recoveryCode = checkElement(
        document.getElementById('recovery-code-display'),
        'ABCD-EFGH-JKMN-PQRS-TVWX',
        /-/,
      );
      recModal.style.display = 'none';

      // Key backup code
      const kbModal = document.getElementById('key-backup-modal');
      kbModal.style.display = 'flex';
      out.keyBackupCode = checkElement(
        document.getElementById('key-backup-code'),
        'ABCD-EFGH-JKMN-PQRS-TVWX-2345-6789',
        /-/,
      );
      kbModal.style.display = 'none';

      // PQ key bar fingerprint
      const pqBar = document.getElementById('pq-key-bar');
      const fp = document.createElement('code');
      fp.className = 'pq-key-bar__fingerprint';
      pqBar.replaceChildren(fp);
      pqBar.hidden = false;
      out.pqFingerprint = checkElement(fp, '0123 4567 89ab cdef 0123 4567 89ab cdef', / /);
      pqBar.replaceChildren();
      pqBar.hidden = true;

      // Contact profile fingerprint
      const profileDrawer = document.getElementById('contact-profile-panel');
      profileDrawer.style.display = 'block';
      out.contactFingerprint = checkElement(
        document.getElementById('contact-profile-fingerprint'),
        '0123 4567 89ab cdef 0123 4567 89ab cdef',
        / /,
      );
      profileDrawer.style.display = 'none';

      return { out, overflow: document.documentElement.scrollWidth > window.innerWidth };
    }, locale, dir);
    for (const [k, issues] of Object.entries(res.out)) {
      check(issues.length === 0, `390px ${locale} ${k}: ${issues.join('; ')}`);
    }
    check(!res.overflow, `390px ${locale} codes check caused horizontal overflow`);
  }
  await p.evaluate(() => { document.documentElement.lang = 'en'; document.documentElement.dir = 'ltr'; });

  // ---- tablet ----
  step = 'tablet';
  const t = await openPage(browser, gw.url, tablet, 'Tablet');
  allErrs.push(t);
  await noOverflow(t, 'tablet, welcome screen');
  await createRoomAndSend(t, 'tab-' + Math.random().toString(36).slice(2, 7), 'tm-' + Math.random().toString(36).slice(2, 7));
  await noOverflow(t, 'tablet, conversation');
  const tform = await rectOf(t, '#message-form');
  check(insideViewport(tform), `tablet #message-form not inside viewport: ${JSON.stringify(tform)}`);
  const tToggle = await t.evaluate(() => getComputedStyle(document.getElementById('menu-toggle')).display !== 'none');
  if (tToggle) {
    await t.tap('#menu-toggle');
    await until(t, () => document.getElementById('sidebar').classList.contains('active'));
    await settle();
    await noOverflow(t, 'tablet, sidebar open');
  }
  step = 'tablet-settings';
  {
    await t.evaluate(() => document.getElementById('settings-btn').click());
    check(await until(t, () => getComputedStyle(document.getElementById('settings-modal')).display !== 'none'), 'tablet settings did not open');
    await settle();
    await noOverflow(t, 'tablet, settings open');
  }

  // ---- breakpoint ----
  step = 'breakpoint';
  const bp = await openPage(browser, gw.url, { width: 769, height: 900 }, 'Desk');
  allErrs.push(bp);
  const desk = await bp.evaluate(() => {
    const s = document.getElementById('sidebar').getBoundingClientRect();
    return { left: s.left, right: s.right, w: s.width, menu: getComputedStyle(document.getElementById('menu-toggle')).display };
  });
  check(desk.left >= -0.5 && desk.right > 100, `at 769px the sidebar should be docked on screen: ${JSON.stringify(desk)}`);
  await noOverflow(bp, '769px desktop layout');
  await bp.setViewport({ width: 768, height: 900 });
  await settle();
  const mob = await bp.evaluate(() => document.getElementById('sidebar').getBoundingClientRect().right);
  check(mob <= 0.5, `at 768px the sidebar should be an off-canvas drawer, right edge ${mob}`);

  step = 'page-errors';
  const errs = allErrs.flatMap((pg) => pg._errs);
  check(errs.length === 0, `page errors: ${errs.join(' | ')}`);
} catch (e) {
  fail(`threw: ${e.stack || e.message}`);
} finally {
  await browser.close().catch(() => {});
  await gw.stop?.();
}
if (failures.length) { console.error(`SMOKE FAILED: ${failures.length} problem(s)`); process.exit(1); }
console.log(`SMOKE PASSED: phone 390x844 and tablet 768x1024 layout (no overflow, drawer, composer, keyboard inset, create+send, ${MIN_TARGET}px targets, 769 breakpoint)`);
process.exit(0);
