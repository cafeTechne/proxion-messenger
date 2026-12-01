// Signed-in gateway-less web E2E (R106). The other smoke (smoke_web_nogw.mjs)
// stops at the OIDC redirect; this one completes a real login against a live CSS
// pod and drives the assembled signed-in UI: the boot runs clean, a room is
// created and a message posted and rendered, and it survives a reload. This is
// the automated version of the manual sign-in pass.
//
// It works headlessly by (1) serving the built app over https with a self-signed
// cert so OIDC accepts the client-id document, (2) letting CSS trust that cert,
// and (3) seeding CSS's account cookie so the consent screen can be authorized.
//
//   node web/smoke_web_signedin.mjs
//   PROXION_BROWSER=firefox PROXION_FIREFOX=/path/to/firefox node web/smoke_web_signedin.mjs
// Firefox uses an HTTPS provider, the real password form and the production CSP.
// Its clipboard check observes a real write, without OS readback. Needs a Node
// version with tls.setDefaultCACertificates for the isolated fixture trust.
// Needs a browser, openssl and CSS. Missing prerequisites fail required runs.

import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync, statSync } from 'fs';
import { spawn } from 'child_process';
import { createServer as https } from 'https';
import { createServer as net } from 'net';
import { tmpdir } from 'os';
import { join, extname, normalize, resolve } from 'path';
import * as nodeTls from 'node:tls';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer-core';
import { skipSmoke } from './scripts/smoke-status.mjs';
import { startCss, provisionAccount } from './scripts/css-harness.mjs';
import { settleName, consentClick } from './scripts/e2e-signin.mjs';
import { historyTranscriptJourney } from './scripts/history-transcript-journey.mjs';

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)));
const FIREFOX = process.env.PROXION_BROWSER === 'firefox';
const BROWSER_EXECUTABLE = (FIREFOX ? [process.env.PROXION_FIREFOX, '/usr/bin/firefox'] : [
  process.env.PROXION_CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
]).filter(Boolean).find((p) => p && existsSync(p));
if (!BROWSER_EXECUTABLE) skipSmoke(FIREFOX ? 'Set PROXION_FIREFOX to Firefox.' : 'No Chrome/Edge found; set PROXION_CHROME.');
if (FIREFOX && typeof nodeTls.setDefaultCACertificates !== 'function') skipSmoke('The Firefox HTTPS fixture needs Node with tls.setDefaultCACertificates.');

let step = 'init';
const fail = (m) => { console.error(`  \u2717 [${step}] ${m}`); process.exitCode = 1; };
const ok = (m) => console.log(`  \u2713 ${m}`);
const freePort = () => new Promise((r, j) => { const s = net(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); s.on('error', j); });
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.jsonld': 'application/ld+json', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };

// Generate a throwaway self-signed cert for 127.0.0.1. Returns { key, cert } or null.
async function makeCert(dir) {
  const keyPath = join(dir, 'key.pem'), certPath = join(dir, 'cert.pem');
  const okGen = await new Promise((res) => {
    const p = spawn('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath,
      '-days', '1', '-nodes', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'],
      { stdio: 'ignore' });
    p.on('exit', (c) => res(c === 0));
    p.on('error', () => res(false));
  });
  if (!okGen || !existsSync(certPath)) return null;
  return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
}

let browser = null, page = null, srv = null, css = null, buildDir = null, certDir = null, downloadDir = null, originalCa = null;
async function cleanup() {
  try { if (browser) await browser.close(); } catch { /**/ }
  try { if (srv) srv.close(); } catch { /**/ }
  try { if (css) css.stop(); } catch { /**/ }
  for (const d of [buildDir, certDir, downloadDir]) { try { if (d) rmSync(d, { recursive: true, force: true }); } catch { /**/ } }
  if (originalCa) nodeTls.setDefaultCACertificates(originalCa);
}

try {
  step = 'cert';
  certDir = mkdtempSync(join(tmpdir(), 'proxion-cert-'));
  const tls = await makeCert(certDir);
  if (!tls) { await cleanup(); skipSmoke('openssl could not make a cert.'); }

  step = 'build';
  buildDir = mkdtempSync(join(tmpdir(), 'proxion-web-'));
  await new Promise((res, rej) => { const b = spawn(process.execPath, [join(HERE, 'scripts', 'build-web.mjs'), HERE, buildDir]); b.on('exit', (c) => c === 0 ? res() : rej(new Error('build ' + c))); });
  // The test pod is http, so relax the https-only CSP; point the client-id doc at
  // this https origin so OIDC accepts it.
  const idxPath = join(buildDir, 'index.html');
  if (!FIREFOX) writeFileSync(idxPath, readFileSync(idxPath, 'utf8').replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, ''));
  const port = await freePort();
  const origin = `https://127.0.0.1:${port}/`;
  writeFileSync(join(buildDir, 'clientid.jsonld'), JSON.stringify({
    '@context': ['https://www.w3.org/ns/solid/oidc-context.jsonld'],
    client_id: origin + 'clientid.jsonld', client_name: 'Proxion', client_uri: origin,
    redirect_uris: [origin], scope: 'openid profile offline_access webid',
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none',
  }));
  srv = https({ key: tls.key, cert: tls.cert }, (req, rs) => {
    try {
      let p = decodeURIComponent(req.url.split('?')[0]);
      if (p.endsWith('/')) p += 'index.html';
      const fp = normalize(join(buildDir, p));
      if (!fp.startsWith(buildDir) || !existsSync(fp) || statSync(fp).isDirectory()) { rs.writeHead(404); rs.end(); return; }
      rs.writeHead(200, { 'Content-Type': MIME[extname(fp)] || 'application/octet-stream' });
      rs.end(readFileSync(fp));
    } catch (e) { rs.writeHead(500); rs.end(String(e)); }
  });
  await new Promise((r) => srv.listen(port, '127.0.0.1', r));
  ok('built + serving the web app over https');

  step = 'css';
  if (FIREFOX) {
    originalCa = nodeTls.getCACertificates('default');
    nodeTls.setDefaultCACertificates([...originalCa, tls.cert.toString()]);
  }
  css = await startCss({ allowSelfSignedClientId: true,
    ...(FIREFOX ? { accessControl: 'wac', tls: { keyPath: join(certDir, 'key.pem'), certPath: join(certDir, 'cert.pem') } } : {}) }).catch(() => null);
  if (!css) { await cleanup(); skipSmoke('no CSS pod available (offline / npx blocked).'); }
  const acct = await provisionAccount(css.url, { email: `signedin-${Date.now()}@test.example`, password: 'pw-12345678', label: 'signedin' });
  ok('CSS pod up + account provisioned');

  if (FIREFOX) downloadDir = mkdtempSync(join(tmpdir(), 'proxion-transcript-firefox-'));
  browser = await puppeteer.launch(FIREFOX ? { browser: 'firefox', executablePath: BROWSER_EXECUTABLE,
    headless: true, acceptInsecureCerts: true, downloadBehavior: { policy: 'allow', downloadPath: downloadDir } }
    : { executablePath: BROWSER_EXECUTABLE, headless: 'new', args: ['--no-sandbox', '--disable-gpu', '--ignore-certificate-errors'] });
  page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  // Failed pod fetches (404 for a not-yet-created resource, 409 for an existing
  // container) are expected during bootstrapping and handled by the app; they are
  // not JS errors. Only flag uncaught exceptions and other console errors.
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('console.error: ' + m.text()); });
  const cssHost = new URL(css.url).hostname;
  if (!FIREFOX) for (const [name, value] of Object.entries(acct.cookies)) await page.setCookie({ name, value, domain: cssHost, path: '/' });

  // ── Sign in through the real OIDC + consent flow ──
  step = 'signin';
  await page.goto(origin + '?mode=web', { waitUntil: 'networkidle2', timeout: 30000 });
  await new Promise((r) => setTimeout(r, 500));
  await page.evaluate((u) => { window.proxionWebLogin(u); }, css.url);
  if (FIREFOX) {
    // Firefox does not adopt this fixture's injected account cookie. Exercise
    // the provider's real form instead of assuming consent is the next page.
    await page.waitForSelector('#email', { timeout: 25000 });
    await page.type('#email', acct.email);
    await page.type('#password', acct.password);
    await page.waitForFunction(() => document.querySelector('#mainForm button[type="submit"]')?.disabled === false);
    await page.click('#mainForm button[type="submit"]');
  }
  await page.waitForSelector('input[name="webId"]', { timeout: 25000 });
  await page.click('input[name="webId"]');
  await consentClick(page, '#authorize');
  await new Promise((r) => setTimeout(r, 5000));

  const booted = await page.evaluate(() => ({
    mode: window.proxionTransport && window.proxionTransport.mode,
    hasWebDm: typeof window.proxionWebDm,
    signin: document.getElementById('web-signin-modal') ? getComputedStyle(document.getElementById('web-signin-modal')).display : 'n/a',
  }));
  if (booted.mode === 'web' && booted.hasWebDm === 'object' && booted.signin === 'none') ok('signed in: the signed-in boot ran (PodSocket + engines installed)');
  else fail(`signed-in boot incomplete: ${JSON.stringify(booted)}`);

  // A new account has no name: it is asked once, and the header then shows it.
  step = 'name';
  if (await settleName(page, 'Signed In')) ok('the new account was asked for a name');
  else fail('the new account was not asked for a name');
  await new Promise((r) => setTimeout(r, 300));
  const hdr = await page.evaluate(() => document.getElementById('username').textContent.trim());
  if (hdr === 'Signed In') ok('the header shows the chosen name');
  else fail(`header: ${JSON.stringify(hdr)}`);

  // ── Create a room and post a message ──
  step = 'room';
  const roomName = 'e2e-' + Math.random().toString(36).slice(2, 7);
  const msg = 'hello-' + Math.random().toString(36).slice(2, 7);
  await page.evaluate(() => document.getElementById('create-room-btn').click());
  await page.waitForSelector('#room-name-input', { visible: true, timeout: 10000 });
  await page.type('#room-name-input', roomName);
  await page.click('#room-create-submit');
  // The room opens; wait for the sidebar entry + active view.
  await page.waitForFunction((n) => Array.from(document.querySelectorAll('#room-list li, nav li')).some((el) => el.textContent.includes(n)), { timeout: 15000 }, roomName)
    .then(() => ok('created a room, it appears in the sidebar'))
    .catch(() => fail('created room did not appear in the sidebar'));

  // The dialog's Copy button puts the link itself on the clipboard (the
  // desktop share sheet used to hand over only the "Join me" text).
  step = 'invite-copy';
  if (FIREFOX) {
    // BiDi cannot grant Firefox clipboard-read permission. Observe the real
    // write resolving instead; this does not verify the OS clipboard contents.
    await page.evaluate(() => {
      const write = navigator.clipboard.writeText.bind(navigator.clipboard);
      navigator.clipboard.writeText = async value => {
        await write(value);
        window.__copiedInvite = value;
      };
    });
  } else await browser.defaultBrowserContext().overridePermissions(origin, ['clipboard-read', 'clipboard-write', 'clipboard-sanitized-write']);
  await page.waitForSelector('#room-invite-copy-btn', { visible: true, timeout: 10000 });
  const shown = await page.evaluate(() => document.getElementById('room-invite-url').textContent.trim());
  await page.click('#room-invite-copy-btn');
  await new Promise((r) => setTimeout(r, 300));
  if (FIREFOX) await page.waitForFunction(() => !!window.__copiedInvite, { timeout: 5000 });
  const copied = FIREFOX ? await page.evaluate(() => window.__copiedInvite || '')
    : await page.evaluate(() => navigator.clipboard.readText()).catch(() => '');
  const shareShown = await page.evaluate(() => !document.getElementById('room-invite-share-btn').hidden);
  if (/^https?:\/\//.test(copied) && copied === shown && !shareShown) ok(FIREFOX
    ? 'Copy invite link completes a real clipboard write; OS readback not tested'
    : 'Copy invite link copies the link; no share sheet button on desktop');
  else fail(`invite copy: shown=${JSON.stringify(shown)} copied=${JSON.stringify(copied)} shareShown=${shareShown}`);

  // Close the "Room created" step (it shows the invite link) so the composer
  // is reachable, then open the room so the composer sends into it.
  await page.evaluate(() => document.getElementById('room-create-done-btn')?.click());
  await page.evaluate((n) => {
    const li = Array.from(document.querySelectorAll('#room-list li, nav li')).find((el) => el.textContent.includes(n));
    if (li) li.click();
  }, roomName);
  await new Promise((r) => setTimeout(r, 1500));
  await page.waitForSelector('#message-input', { timeout: 10000 });
  await page.focus('#message-input');
  await page.type('#message-input', msg);
  await page.keyboard.press('Enter');
  await page.waitForFunction((m) => document.getElementById('message-feed') && document.getElementById('message-feed').innerText.includes(m), { timeout: 15000 }, msg)
    .then(() => ok('posted a message, it rendered'))
    .catch(() => fail('posted message did not render'));

  // ── Reload: the room + message persist from the pod ──
  step = 'reload';
  await page.reload({ waitUntil: 'networkidle2', timeout: 30000 });
  await new Promise((r) => setTimeout(r, 6000));
  const persisted = await page.evaluate((n) => Array.from(document.querySelectorAll('#room-list li, nav li')).some((el) => el.textContent.includes(n)), roomName);
  if (persisted) ok('after reload the room is still there (persisted to the pod)');
  else fail('room did not persist across reload');

  step = 'transcript-download';
  await historyTranscriptJourney(page, { downloadDirectory: downloadDir });

  if (errors.length) fail('page errors during the signed-in session:\n    ' + errors.slice(0, 8).join('\n    '));
  else ok('no page/console errors through the whole signed-in session');

  console.log(process.exitCode ? '\nSMOKE FAILED' : '\nSMOKE PASSED');
} catch (e) {
  fail(e && e.stack ? e.stack : String(e));
  if (step === 'css' && css) console.error('  · Provider fixture: ' + css._log().slice(-2500));
  if (page) {
    const diagnostic = await page.evaluate(() => ({ path: location.origin + location.pathname,
      title: document.title, signinError: document.getElementById('web-signin-error')?.textContent,
      prompt: document.querySelector('h1, h2')?.textContent })).catch(() => null);
    if (diagnostic) console.error('  · Page state (no URL parameters): ' + JSON.stringify(diagnostic));
  }
  console.log('\nSMOKE FAILED');
} finally {
  await cleanup();
}
