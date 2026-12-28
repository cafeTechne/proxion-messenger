// Account lifecycle in the browser build, against a live CSS pod: a new account
// with no name is asked for one, the name shows in the header and survives a
// reload, "Sign out of pod" really signs out, a second account signed in on
// the same browser shows its own name (not the first's), a second device
// signing in as the first account gets its name back from the pod profile, and
// a key backup saved to the pod is owner-only and can be deleted again.
//
//   node web/smoke_web_account.mjs
// Needs Chrome (or PROXION_CHROME), openssl, and npx (for CSS). Self-skips if
// the cert or CSS cannot be produced.

import { existsSync } from 'fs';
import { resolve, join } from 'path';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';
import { startCss, provisionAccount } from './scripts/css-harness.mjs';
import { buildAndServeHttps, signIn } from './scripts/e2e-signin.mjs';

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)));
const CHROME = [
  process.env.PROXION_CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
].filter(Boolean).find((p) => p && existsSync(p));
if (!CHROME) skipSmoke('No Chrome/Edge found; set PROXION_CHROME.');

let step = 'init';
const fail = (m) => { console.error(`  \u2717 [${step}] ${m}`); process.exitCode = 1; };
const ok = (m) => console.log(`  \u2713 ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let browser = null, served = null, css = null;
async function cleanup() {
  try { if (browser) await browser.close(); } catch { /**/ }
  try { if (served) served.server.close(); } catch { /**/ }
  try { if (css) css.stop(); } catch { /**/ }
}

const header = (page) => page.evaluate(() => document.getElementById('username')?.textContent.trim());

// Drop every cookie for the pod host so the next OIDC login starts clean (the
// provider would otherwise remember the previous account's session).
async function clearPodCookies(page, cssUrl) {
  const cookies = await page.cookies(cssUrl);
  if (cookies.length) await page.deleteCookie(...cookies);
}

try {
  step = 'serve';
  served = await buildAndServeHttps(HERE, join(HERE, 'scripts', 'build-web.mjs'));
  if (!served) { await cleanup(); skipSmoke('could not build/serve over https (openssl?).'); }
  ok('built + serving the web app over https');

  step = 'css';
  css = await startCss({ allowSelfSignedClientId: true }).catch(() => null);
  if (!css) { await cleanup(); skipSmoke('no CSS pod available (offline / npx blocked).'); }
  const alice = await provisionAccount(css.url, { email: `alice-${Date.now()}@test.example`, password: 'pw-12345678', label: 'alice' });
  const bob = await provisionAccount(css.url, { email: `bob-${Date.now()}@test.example`, password: 'pw-12345678', label: 'bob' });
  ok('CSS pod up + two accounts provisioned');

  browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox', '--disable-gpu', '--ignore-certificate-errors'] });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

  // ── A new account is asked for a name; it shows and survives a reload ──
  step = 'name prompt';
  const asked = await signIn(page, { appOrigin: served.origin, cssUrl: css.url, cookies: alice.cookies, name: 'Alice Smoke' });
  if (asked) ok('a new account with no name is asked for one (Settings name field)');
  else fail('a new account with no name was not asked for one');
  await sleep(500);
  if ((await header(page)) === 'Alice Smoke') ok('the header shows the name just entered');
  else fail(`header after naming: ${JSON.stringify(await header(page))}`);
  await sleep(2000);   // the name is written to the pod profile in the background

  step = 'reload';
  await page.reload({ waitUntil: 'networkidle2', timeout: 30000 });
  await page.waitForFunction(() => typeof window.proxionWebDm === 'object', { timeout: 20000 });
  const reloaded = await page.evaluate(async () => {
    await window.proxionNameCheck;
    return { header: document.getElementById('username')?.textContent.trim(), settings: document.getElementById('settings-modal').style.display };
  });
  if (reloaded.header === 'Alice Smoke' && reloaded.settings !== 'flex') ok('after reload the header shows the name and nothing asks again');
  else fail(`after reload: ${JSON.stringify(reloaded)}`);

  // ── Key backup: save an owner-only pod copy, then delete it ──
  step = 'key backup';
  const backupUrl = alice.storageRoot + 'proxion/recovery/key-backup.json';
  await page.evaluate(() => document.getElementById('settings-btn').click());
  const shown = await page.evaluate(() => ({
    section: !document.getElementById('settings-key-backup').hidden,
    kit: getComputedStyle(document.getElementById('settings-backup-actions')).display,
  }));
  if (shown.section && shown.kit === 'none') ok('Settings shows the browser key backup and hides the desktop recovery kit');
  else fail(`backup section: ${JSON.stringify(shown)}`);
  await page.evaluate(() => document.getElementById('key-backup-create-btn').click());
  const code = await page.evaluate(() => document.getElementById('key-backup-code').textContent);
  if (/^([2-9A-Z]{4}-){6}[2-9A-Z]{4}$/.test(code)) ok('Create key backup shows a 28-symbol recovery code');
  else fail(`recovery code: ${JSON.stringify(code)}`);
  await page.click('#key-backup-confirm');
  await page.click('#key-backup-save-btn');
  await page.waitForFunction(() => /pod/i.test(document.getElementById('key-backup-modal-status').textContent)
    && !document.getElementById('key-backup-modal-status').textContent.endsWith('…'), { timeout: 60000 });
  const saved = await page.evaluate(() => document.getElementById('key-backup-modal-status').textContent);
  const anon = await fetch(backupUrl).then((r) => r.status).catch(() => 0);
  if (saved === 'Saved to your pod.' && anon === 401) ok('the backup is saved to the pod and an anonymous read gets 401');
  else fail(`save: status=${JSON.stringify(saved)} anonymous=${anon}`);
  await page.click('#key-backup-close-btn');
  const waitBackupStatus = () => page.waitForFunction(
    () => { const t = document.getElementById('key-backup-status').textContent; return t !== '' && !t.endsWith('…'); },
    { timeout: 20000 },
  ).then(() => page.evaluate(() => document.getElementById('key-backup-status').textContent));
  await page.evaluate(() => { document.getElementById('key-backup-status').textContent = ''; document.getElementById('key-backup-delete-btn').click(); });
  await page.waitForSelector('#confirm-ok', { visible: true, timeout: 5000 });
  await page.click('#confirm-ok');
  const first = await waitBackupStatus();
  // When no pod copy exists, Delete pod copy reports it directly without prompting.
  await page.evaluate(() => { document.getElementById('key-backup-status').textContent = ''; document.getElementById('key-backup-delete-btn').click(); });
  const again = await waitBackupStatus();
  const askedAgain = await page.evaluate(() => getComputedStyle(document.getElementById('confirm-modal')).display !== 'none');
  if (first === 'Pod copy deleted.' && again === 'There was no key backup in your pod.' && !askedAgain) ok('Delete pod copy removes the backup from the pod');
  else fail(`delete: first=${JSON.stringify(first)} again=${JSON.stringify(again)} askedAgain=${askedAgain}`);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.getElementById('settings-modal').style.display !== 'flex', { timeout: 5000 }).catch(() => {});

  // ── Sign out of pod actually signs out ──
  step = 'sign out';
  await page.evaluate(() => document.getElementById('settings-btn').click());
  await page.evaluate(() => document.getElementById('settings-pod-logout-btn').click());
  await page.waitForSelector('#confirm-ok', { visible: true, timeout: 5000 });
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 20000 }).catch(() => null),
    page.click('#confirm-ok'),
  ]);
  await sleep(1500);
  const out = await page.evaluate(() => ({
    signin: getComputedStyle(document.getElementById('web-signin-modal')).display,
    engines: typeof window.proxionWebDm,
    name: (window.proxionAppStorage || localStorage).getItem('proxion_display_name'),
    webid: (window.proxionAppStorage || localStorage).getItem('proxion_pod_webid'),
  }));
  if (out.signin !== 'none' && out.engines === 'undefined' && !out.name && !out.webid) ok('sign out reloads to the sign-in screen and forgets the account');
  else fail(`after sign out: ${JSON.stringify(out)}`);

  // ── A second account on the same browser shows its own name ──
  step = 'second account';
  await clearPodCookies(page, css.url);
  const askedBob = await signIn(page, { appOrigin: served.origin, cssUrl: css.url, cookies: bob.cookies });
  const bobState = await page.evaluate(() => ({
    header: document.getElementById('username')?.textContent.trim(),
    field: document.getElementById('settings-display-name').value,
    stored: (window.proxionAppStorage || localStorage).getItem('proxion_display_name'),
  }));
  if (askedBob && bobState.header !== 'Alice Smoke' && !bobState.field && bobState.stored !== 'Alice Smoke') {
    ok("the second account does not inherit the first account's name, and is asked for its own");
  } else fail(`second account: asked=${askedBob} ${JSON.stringify(bobState)}`);

  // ── Another device signing in as the first account restores its name ──
  step = 'second device';
  const ctx2 = await browser.createBrowserContext();
  const page2 = await ctx2.newPage();
  page2.on('pageerror', (e) => errors.push('device2 pageerror: ' + e.message));
  // This account already publishes keys, so the new device is warned first.
  const signing2 = signIn(page2, { appOrigin: served.origin, cssUrl: css.url, cookies: alice.cookies });
  signing2.catch(() => {});
  await page2.waitForSelector('#key-restore-cancel-btn', { visible: true, timeout: 60000 });
  await page2.click('#key-restore-cancel-btn');
  await page2.waitForSelector('#confirm-ok', { visible: true });
  await page2.click('#confirm-ok');
  const asked2 = await signing2;
  await sleep(300);
  const h2 = await header(page2);
  if (!asked2 && h2 === 'Alice Smoke') ok('a second device gets the name back from the pod profile and shows it in the header');
  else fail(`second device: asked=${asked2} header=${JSON.stringify(h2)}`);

  if (errors.length) fail('page errors:\n    ' + errors.slice(0, 8).join('\n    '));
  else ok('no uncaught page errors');

  console.log(process.exitCode ? '\nSMOKE FAILED' : '\nSMOKE PASSED');
} catch (e) {
  fail(e && e.stack ? e.stack : String(e));
  console.log('\nSMOKE FAILED');
} finally {
  await cleanup();
}
