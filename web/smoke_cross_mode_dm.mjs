import { bridgeAccountJourney } from './scripts/bridge-account-journey.mjs';
import { dmOutboxJourney } from './scripts/dm-outbox-journey.mjs';
// Cross-mode DM smoke: Proxion desktop (a gateway with a pod) and the Proxion
// browser build messaging each other through their pods.
//
// A throwaway CSS holds two conversation accounts and a replacement pod account. Alice runs the desktop client: a gateway
// connected to her pod (only inside this smoke, pointed at the throwaway CSS).
// Bob runs the browser build, signed in to his pod. Checks:
//   - Bob adds Alice by WebID and sends; Alice gets a message request, accepts,
//     and reads the plaintext, marked verified
//   - Alice replies through her gateway's pod bridge; Bob reads it
//   - every drop either side wrote is ciphertext, and Alice's inbox is drained
//   - a forged, unsigned drop "from Bob" is not opened
//   - presence flows both ways
//   - encrypted file and real recorded voice controls work both ways, including
//     upload/delivery failures, durable draft retries and history reload
//   - Alice blocks Bob; his next DM is deleted unread
//
//   node web/smoke_cross_mode_dm.mjs
// Needs Chrome (or PROXION_CHROME), python, openssl, and npx (for CSS). Self-skips
// if the cert or CSS cannot be produced.

import { existsSync, mkdtempSync } from 'fs';
import { spawn } from 'child_process';
import { tmpdir } from 'os';
import { resolve, join } from 'path';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { dmReceiptReconciliationJourney, dmReceiveRecoveryJourney } from './scripts/dm-receipt-journey.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';
import { startCss, provisionAccount, makeAuthSession, freePort } from './scripts/css-harness.mjs';
import { buildAndServeHttps, signIn } from './scripts/e2e-signin.mjs';

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)));
const REPO = resolve(HERE, '..');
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

let browser = null, served = null, css = null, gw = null;
async function cleanup() {
  try { if (browser) await browser.close(); } catch { /**/ }
  try { if (served) served.server.close(); } catch { /**/ }
  try { if (gw) gw.kill(); } catch { /**/ }
  try { if (css) css.stop(); } catch { /**/ }
}

// Alice's desktop gateway, connected to HER pod on the throwaway CSS.
async function startGateway(cssUrl, acct) {
  const httpPort = await freePort(), wsPort = await freePort();
  const dataDir = mkdtempSync(join(tmpdir(), 'proxion-xmode-'));
  const env = {
    ...process.env,
    PROXION_DATA_DIR: dataDir, PROXION_HTTP_PORT: String(httpPort), PROXION_WS_PORT: String(wsPort),
    PROXION_HOST: '127.0.0.1', PROXION_PUBLIC_URL: '', PROXION_REQUIRE_AUTH: '0',
    PROXION_CSS_URL: cssUrl, PROXION_CSS_EMAIL: acct.email, PROXION_CSS_PASSWORD: acct.password,
    PROXION_ALLOW_PRIVATE_RELAY: '1', PROXION_WEB_DIR: HERE,
    PYTHONPATH: join(REPO, 'proxion-messenger-core', 'src'),
  };
  const p = spawn('python', ['scripts/run_test_gateway.py'], { cwd: REPO, env });
  let log = '';
  p._log = () => log;
  p.stdout.on('data', (d) => { log += d; });
  p.stderr.on('data', (d) => { log += d; });
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline && !/PROXION_GATEWAY_READY/.test(log)) {
    if (p.exitCode !== null) throw new Error('gateway exited:\n' + log.slice(-800));
    await sleep(300);
  }
  gw = p;
  const url = `http://127.0.0.1:${httpPort}/`;
  // The pod connects before the HTTP server binds; wait for it.
  for (let i = 0; i < 120; i++) {
    if (p.exitCode !== null) throw new Error('gateway exited:\n' + log.slice(-800));
    if (await fetch(url).then((r) => r.ok).catch(() => false)) return { url };
    await sleep(500);
  }
  throw new Error('gateway HTTP never came up:\n' + log.slice(-800));
}

const feedText = (page) => page.evaluate(() => document.getElementById('message-feed')?.innerText || '');
const openThread = (page, webid) => page.evaluate((w) => {
  document.getElementById('nav-' + w)?.querySelector('.dm-item-body')?.click();
}, webid);

async function send(page, text) {
  await page.focus('#message-input');
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
  await sleep(600);
  const prompted = await page.evaluate(() => { const m = document.getElementById('confirm-modal'); return !!m && getComputedStyle(m).display !== 'none'; });
  if (prompted) return 'prompted';   // a key was missing: never send plaintext here
  return page.waitForFunction((t) => Array.from(document.querySelectorAll('#message-feed [id^="msg-"]'))
    .some((el) => el.innerText.includes(t) && !el.classList.contains('msg-pending')), { timeout: 25000 }, text)
    .then(() => true).catch(() => false);
}

const waitFor = (page, fn, arg, timeout = 30000) => page.waitForFunction(fn, { timeout, polling: 500 }, arg)
  .then(() => true).catch(() => false);

try {
  step = 'serve';
  // Browser/native payload migration remains a separate compatibility contract.
  served = await buildAndServeHttps(HERE, join(HERE, 'scripts', 'build-web.mjs'));
  if (!served) { await cleanup(); skipSmoke('could not build/serve over https (openssl?).'); }

  step = 'css';
  css = await startCss({ allowSelfSignedClientId: true }).catch(() => null);
  if (!css) { await cleanup(); skipSmoke('no CSS pod available (offline / npx blocked).'); }
  const stamp = Date.now();
  const alice = await provisionAccount(css.url, { email: `alice-${stamp}@test.example`, password: 'pw-12345678', label: 'alice' });
  const bob = await provisionAccount(css.url, { email: `bob-${stamp}@test.example`, password: 'pw-12345678', label: 'bob' });
  const alternate = await provisionAccount(css.url, { email: `alternate-${stamp}@test.example`, password: 'pw-12345678', label: 'alternate' });
  const aliceSession = await makeAuthSession(alice);
  ok('CSS up, Alice (desktop) and Bob (browser build) provisioned');

  step = 'gateway';
  const A = await startGateway(css.url, alice);
  ok('Alice\'s gateway is up and connected to her pod');

  // Provisioning must work before a desktop tab has supplied its own policies.
  const startupInbox = alice.storageRoot + 'proxion/dm-inbox/';
  let startupDrop;
  for (let attempt = 0; attempt < 60; attempt++) {
    const response = await fetch(startupInbox, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"startupProbe":true}' });
    if (response.ok) { startupDrop = new URL(response.headers.get('location'), startupInbox).href; break; }
    await sleep(500);
  }
  if (!startupDrop) throw Error('gateway inbox was not appendable before the desktop opened');
  const privateDrop = await fetch(startupDrop);
  if (![401, 403].includes(privateDrop.status)) throw Error('startup drop was publicly readable');
  if (!(await aliceSession.fetch(startupDrop, { method: 'DELETE' })).ok) throw Error('startup drop cleanup failed');
  ok(`${css.accessControl} inbox accepts a private drop before the desktop UI opens`);

  browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox', '--disable-gpu', '--ignore-certificate-errors', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
  const pageA = await (await browser.createBrowserContext()).newPage();
  const pageB = await (await browser.createBrowserContext()).newPage();
  const errs = [];
  pageA.on('pageerror', (e) => errs.push('A: ' + e.message));
  pageB.on('pageerror', (e) => errs.push('B: ' + e.message));

  // Everything Alice's client asks the bridge to write, and everything Bob's
  // browser POSTs into a drop box, is checked for plaintext below.
  const aliceWrites = [];
  const cdp = await pageA.createCDPSession();
  await cdp.send('Network.enable');
  cdp.on('Network.webSocketFrameSent', (e) => {
    try { const m = JSON.parse(e.response.payloadData); if (m.cmd === 'pod_fetch' && m.method === 'POST') aliceWrites.push(m); } catch { /**/ }
  });
  const bobDrops = [];
  pageB.on('request', (r) => { if (r.method() === 'POST' && /\/proxion\/dm-inbox\/$/.test(r.url())) bobDrops.push(r.postData() || ''); });

  step = 'alice-open';
  await pageA.evaluateOnNewDocument(() => {
    // This smoke covers pod delivery, which desktop users reach only by turning
    // direct files off (smoke_desktop_direct_dm covers the default).
    try { localStorage.setItem('proxion_display_name', 'Alice'); localStorage.setItem('proxion_pod_setup_skipped', '1'); } catch { /**/ }
    const descriptor = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'onmessage');
    Object.defineProperty(WebSocket.prototype, 'onmessage', { configurable: true, get: descriptor.get,
      set(listener) { descriptor.set.call(this, typeof listener !== 'function' ? listener : event => {
        let packet; try { packet = JSON.parse(event.data); } catch { /* other frame */ }
        if (window.__silenceDmWatch && packet?.type === 'pod_changed' && packet.url?.includes('/dm-inbox/')) {
          window.__mutedDmWatchEvents = (window.__mutedDmWatchEvents || 0) + 1; return;
        }
        listener.call(this, event);
      }); }
    });

  });
  await pageA.goto(A.url, { waitUntil: 'load', timeout: 30000 });
  await pageA.evaluate(() => { const m = document.getElementById('onboarding-modal'); if (m) m.style.display = 'none'; });
  if (await waitFor(pageA, () => window.proxionCrossMode && window.proxionCrossMode.isReady(), undefined, 60000)) ok('Alice\'s pod bridge is ready');
  else throw new Error('pod bridge never ready: ' + JSON.stringify(await pageA.evaluate(() => window.proxionCrossMode?.state())) + '\n' + gw._log().slice(-1500));
  const signer = await (await fetch(alice.storageRoot + 'proxion/identity/signer.json')).json().catch(() => null);
  if (signer && signer.signer && signer.account_did === null) ok('Alice\'s signer.json is public and names her device key, no account did');
  else fail('signer.json: ' + JSON.stringify(signer));

  step = 'bob-signin';
  await signIn(pageB, { appOrigin: served.origin, cssUrl: css.url, cookies: bob.cookies, name: 'Bob' });
  await sleep(2500);
  ok('Bob signed in to the browser build');

  step = 'bob-adds-alice';
  await pageB.evaluate(() => document.getElementById('add-peer-btn').click());
  await pageB.waitForSelector('#add-peer-input', { visible: true, timeout: 10000 });
  await pageB.type('#add-peer-input', alice.webId);
  await pageB.click('#add-peer-submit-btn');
  await pageB.waitForFunction((w) => !!document.getElementById('nav-' + w), { timeout: 15000 }, alice.webId);
  const s1 = await send(pageB, 'xmode-hello-1');
  if (s1 === true) ok('Bob sent Alice an encrypted DM (drop confirmed)');
  else fail('Bob\'s first DM: ' + s1);

  step = 'request';
  const reqShown = await waitFor(pageA, (w) => !!document.querySelector(`[data-mr-webid="${CSS.escape(w)}"]`), bob.webId, 40000);
  if (reqShown) ok('Alice sees a message request from Bob\'s WebID');
  else fail('no message request on Alice\'s side');
  if (!(await feedText(pageA)).includes('xmode-hello-1')) ok('the request is not opened before Alice accepts');
  else fail('the message was shown before accepting');
  await pageA.evaluate((w) => document.querySelector(`[data-mr-webid="${CSS.escape(w)}"] [data-mr-action="accept"]`).click(), bob.webId);
  await pageA.waitForFunction((w) => !!document.getElementById('nav-' + w), { timeout: 20000 }, bob.webId).catch(() => {});
  await openThread(pageA, bob.webId);
  if (await waitFor(pageA, () => (document.getElementById('message-feed')?.innerText || '').includes('xmode-hello-1'), undefined, 30000)) ok('Alice accepted and reads Bob\'s plaintext');
  else fail('after accept Alice\'s feed: ' + JSON.stringify((await feedText(pageA)).slice(0, 300)));
  const unverifiedBadge = await pageA.evaluate(() => {
    const el = Array.from(document.querySelectorAll('#message-feed [id^="msg-"]')).find((e) => e.innerText.includes('xmode-hello-1'));
    return !!el && /unverified/i.test(el.innerText);
  });
  if (!unverifiedBadge) ok('the message is shown as verified (no unverified marker)');
  else fail('Bob\'s message is marked unverified');

  step = 'gating';
  const shown = await pageA.evaluate(() => ['schedule-btn']
    .filter((id) => { const el = document.getElementById(id); return el && getComputedStyle(el).display !== 'none'; }));
  if (!shown.length) ok('scheduling remains unavailable in the WebID thread');
  else fail('still offered: ' + shown.join(', '));

  step = 'reply';
  const s2 = await send(pageA, 'xmode-reply-1');
  if (s2 === true) ok('Alice replied through her gateway\'s pod bridge');
  else fail('Alice\'s reply: ' + s2);
  await openThread(pageB, alice.webId);
  let gotReply = false;
  for (let i = 0; i < 20 && !gotReply; i++) {
    await pageB.evaluate(() => window.proxionWebDm && window.proxionWebDm.drainOnce()).catch(() => {});
    gotReply = (await feedText(pageB)).includes('xmode-reply-1');
    if (!gotReply) await sleep(1200);
  }
  if (gotReply) ok('Bob reads Alice\'s reply');
  else fail('Bob never got the reply: ' + JSON.stringify((await feedText(pageB)).slice(0, 300)));

  step = 'ciphertext';
  const leaks = [...bobDrops, ...aliceWrites.map((m) => m.body || '')].filter((b) => /xmode-/.test(b));
  const allE2e = [...bobDrops, ...aliceWrites.filter((m) => /dm-inbox\/$/.test(m.url)).map((m) => m.body)]
    .every((b) => { try { const e = JSON.parse(b); return e.e2e === true && e.signer && e.sig; } catch { return false; } });
  if (bobDrops.length && aliceWrites.length && !leaks.length && allE2e) ok(`every drop was signed ciphertext (${bobDrops.length + aliceWrites.length} checked)`);
  else fail(`plaintext or unsigned drops: leaks=${leaks.length} allE2e=${allE2e} bob=${bobDrops.length} alice=${aliceWrites.length}`);
  const inboxEmpty = async () => {
    const r = await aliceSession.fetch(alice.storageRoot + 'proxion/dm-inbox/', { headers: { Accept: 'text/turtle' } });
    const ttl = await r.text();
    return r.ok && !/ldp:contains|#contains>/.test(ttl);
  };
  let drained = false;
  for (let i = 0; i < 10 && !drained; i++) { drained = await inboxEmpty(); if (!drained) await sleep(1000); }
  if (drained) ok('Alice\'s DM inbox is empty after the drain');
  else fail('Alice\'s DM inbox still holds drops');

  step = 'silent-watch-reconciliation';
  await pageA.evaluate(() => {
    window.__silenceDmWatch = true; window.__mutedDmWatchEvents = 0;
    const io = window.proxionCrossMode.bridge.io, original = io.podDeleteDmDrop;
    window.__restoreSilentDelete = () => { io.podDeleteDmDrop = original; window.__silenceDmWatch = false; };
    io.podDeleteDmDrop = async (...args) => {
      if (!window.__silentDeleteRejected) { window.__silentDeleteRejected = true; return false; }
      return original(...args);
    };
  });
  await pageB.bringToFront(); const silentText = 'silent-watch-' + Date.now();
  if (await send(pageB, silentText) !== true) throw Error('Silent-watch probe did not send');
  await pageA.bringToFront();
  if (!await waitFor(pageA, text => document.getElementById('message-feed')?.innerText.includes(text), silentText, 35000)) throw Error('Missed notification stranded DM delivery');
  let silentClean = false;
  for (let attempt = 0; attempt < 30 && !silentClean; attempt++) { silentClean = await inboxEmpty(); if (!silentClean) await sleep(1000); }
  if (!silentClean || !await pageA.evaluate(() => window.__silentDeleteRejected)) throw Error('Silent watcher did not retry the rejected acknowledgement');
  const copies = await pageA.evaluate(text => [...document.querySelectorAll('#message-feed [id^="msg-"]')].filter(row => row.innerText.includes(text)).length, silentText);
  if (copies !== 1) throw Error('Silent reconciliation duplicated history');
  const muted = await pageA.evaluate(() => window.__mutedDmWatchEvents || 0); await pageA.evaluate(() => window.__restoreSilentDelete());
  ok(`silent DM watcher (${muted} suppressed events): automatic delivery and rejected-delete retry preserve one readable message without drain hooks`);

  step = 'durable-receipt';
  const receiptErrors = [];
  const receiptConsole = message => { if (message.text().includes('[webdm] decrypt failed')) receiptErrors.push(message.text()); };
  pageA.on('console', receiptConsole);
  await pageA.evaluate(() => { window.proxionCrossMode.bridge.io.podDeleteDmDrop = async () => false; });
  if (await send(pageB, 'receipt-reload') !== true) throw Error('receipt probe was not sent');
  for (let attempt = 0; attempt < 15; attempt++) {
    await pageA.evaluate(() => window.proxionCrossMode.drainOnce());
    if ((await feedText(pageA)).includes('receipt-reload')) break;
    await sleep(500);
  }
  await pageA.reload({ waitUntil: 'networkidle2' });
  await pageA.waitForFunction(() => window.proxionCrossMode?.isReady(), { timeout: 30000 });
  await openThread(pageA, bob.webId);
  await pageA.waitForFunction(() => document.getElementById('message-feed').textContent.includes('receipt-reload'), { timeout: 20000 });
  await pageA.evaluate(() => window.proxionCrossMode.drainOnce());
  if (receiptErrors.length || !await inboxEmpty()) throw Error('desktop receipt did not recover after reload');
  pageA.off('console', receiptConsole);
  ok('desktop durable receipts keep history and clear undeleted inbox ciphertext after reload');

  step = 'external-delete';
  await dmReceiptReconciliationJourney({ sender: pageB, receiver: pageA, send,
    openReceiver: () => openThread(pageA, bob.webId), externalFetch: aliceSession.fetch, label: 'desktop receipt' });

  step = 'receive-recovery';
  await dmReceiveRecoveryJourney({ sender: pageB, receiver: pageA, send,
    openReceiver: () => openThread(pageA, bob.webId), label: 'desktop recovery' });

  step = 'durable-text-outbox';
  await dmOutboxJourney({ sender: pageA, receiver: pageB, openSender: () => openThread(pageA, bob.webId),
    openReceiver: () => openThread(pageB, alice.webId), label: 'bridge text outbox' });
  step = 'bridge-source-account';
  await bridgeAccountJourney({ sender: pageA, receiver: pageB, originalActor: alice.webId, replacementActor: alternate.webId,
    openSender: () => openThread(pageA, bob.webId), openReceiver: () => openThread(pageB, alice.webId),
    setAccount: async which => {
      const account = which === 'original' ? alice : alternate;
      const response = await fetch(new URL('setup/pod', A.url), { method: 'POST', headers: {
        'Content-Type': 'application/json', Origin: new URL(A.url).origin },
        body: JSON.stringify({ css_url: css.url, email: account.email, password: account.password }) });
      if (!response.ok) throw Error('isolated pod credential replacement failed: ' + response.status);
    },
  });

  // Exercise the shared encrypted asset storage protocol in both directions.
  step = 'encrypted-assets';
  const desktopAsset = await pageA.evaluate(async () => {
    const { createDmAttachments, prepareDmAttachment } = await import('./dm-attachments.js');
    const cross = window.proxionCrossMode, owner = cross.state().webid;
    const prepared = await prepareDmAttachment(new Blob([new Uint8Array(65539).map((_, index) => index % 251)]), { name: 'desktop-private.txt', mime: 'text/plain' });
    const result = await createDmAttachments({ fetch: (url, options) => cross.bridge.fetch(url, options) }).upload(owner, prepared);
    if (!result.ok) throw Error('desktop asset upload: ' + result.reason);
    return { owner, content: result.content };
  });
  const browserRead = await pageB.evaluate(async asset => {
    const { createDmAttachments } = await import('./dm-attachments.js');
    const { solidSession } = await import('./auth.js');
    const result = await createDmAttachments({ fetch: (url, options) => fetch(url, { ...options, credentials: 'omit' }), getSelfWebId: () => solidSession.info.webId }).download(asset.owner, asset.content);
    return result.ok && result.bytes.length === 65539 && result.bytes.every((value, index) => value === index % 251);
  }, desktopAsset);
  if (browserRead) ok('browser decrypts exact bytes uploaded through the desktop bridge');
  else fail('browser could not decrypt desktop asset');
  const browserAsset = await pageB.evaluate(async () => {
    const { createDmAttachments, prepareDmAttachment } = await import('./dm-attachments.js');
    const { solidSession } = await import('./auth.js');
    const owner = solidSession.info.webId;
    const prepared = await prepareDmAttachment(new Blob([new Uint8Array(32771).fill(42)]), { name: 'voice.webm', mime: 'audio/webm', kind: 'voice', durationMs: 1500 });
    const result = await createDmAttachments({ fetch: (url, options) => solidSession.fetch(url, options) }).upload(owner, prepared);
    if (!result.ok) throw Error('browser asset upload: ' + result.reason);
    return { owner, content: result.content };
  });
  const desktopRead = await pageA.evaluate(async asset => {
    const { createDmAttachments } = await import('./dm-attachments.js');
    const result = await createDmAttachments({ fetch: (url, options) => window.proxionCrossMode.bridge.fetch(url, options), getSelfWebId: () => window.proxionCrossMode.state().webid }).download(asset.owner, asset.content);
    return result.ok && result.bytes.length === 32771 && result.bytes.every(value => value === 42) && result.manifest.kind === 'voice';
  }, browserAsset);
  if (desktopRead) ok('desktop bridge reads and decrypts browser-hosted encrypted audio payload');
  else fail('desktop could not decrypt browser asset');

  step = 'dm-media-ui';
  for (const acct of [alice, bob]) {
    let sig = null;
    for (let i = 0; i < 40 && sig?.direct_file_v !== 1; i++) {
      sig = await (await fetch(acct.storageRoot + 'proxion/identity/signer.json', { cache: 'no-store' })).json().catch(() => null);
      if (sig?.direct_file_v !== 1) await sleep(500);
    }
    if (sig?.direct_file_v !== 1) throw Error('signer missing direct_file_v=1 for ' + acct.webId + ': ' + JSON.stringify(sig));
  }
  async function directDmUi(sender, receiver, openSender, openReceiver, label) {
    await openSender(); await openReceiver();
    const name = label + '.txt', text = 'private DM bytes '.repeat(3000);
    await sender.evaluate(({ name, text }) => {
      const transfer = new DataTransfer(); transfer.items.add(new File([text], name, { type: 'text/plain' }));
      const input = document.getElementById('file-input'); input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, { name, text });
    await sender.waitForSelector('#file-confirm-modal', { visible: true }); await sender.click('#file-confirm-ok');
    await sleep(1500);
    const earlyToast = await sender.evaluate(() => document.getElementById('toast-container')?.innerText || '');
    let accepted = false;
    for (let i = 0; i < 60 && !accepted; i++) {
      await receiver.evaluate(() => (window.proxionWebDm || window.proxionCrossMode)?.drainOnce()).catch(() => {});
      accepted = await receiver.evaluate(name => {
        const card = [...document.querySelectorAll('[data-direct-transfer]')].find(el => el.textContent.includes(name));
        const btn = card?.querySelector('[data-direct-action="accept"]:not([disabled])');
        if (btn) { btn.click(); return true; }
        return false;
      }, name);
      if (!accepted) await sleep(500);
    }
    if (!accepted) {
      const diag = await Promise.all([
        sender.evaluate(p => ({ toasts: document.getElementById('toast-container')?.innerText, ready: window.proxionDesktopDirectFiles?.service.ready() || window.proxionDirectFiles?.ready(), list: (window.proxionDesktopDirectFiles?.service || window.proxionDirectFiles)?.list(p)?.map(i => ({ phase: i.phase, reason: i.reason, name: i.offer?.file?.name })) }), sender === pageA ? bob.webId : alice.webId),
        receiver.evaluate(p => ({ toasts: document.getElementById('toast-container')?.innerText, cards: document.querySelectorAll('[data-direct-transfer]').length, list: (window.proxionDesktopDirectFiles?.service || window.proxionDirectFiles)?.list(p)?.map(i => ({ phase: i.phase, reason: i.reason, name: i.offer?.file?.name })) }), receiver === pageB ? alice.webId : bob.webId),
      ]);
      throw Error('Direct DM offer never arrived for ' + name + ': ' + JSON.stringify({ earlyToast, diag }));
    }
    let saved = false;
    for (let i = 0; i < 120 && !saved; i++) {
      await sender.evaluate(() => (window.proxionWebDm || window.proxionCrossMode)?.drainOnce()).catch(() => {});
      await receiver.evaluate(() => (window.proxionWebDm || window.proxionCrossMode)?.drainOnce()).catch(() => {});
      saved = await receiver.evaluate(async ({ name, peer }) => {
        const link = document.querySelector(`a[download="${name}"]`);
        if (!link) return false;
        const expected = 'private DM bytes '.repeat(3000);
        const href = link.href;
        let text;
        if (href.startsWith('data:')) {
          // CSP blocks fetch of data: URLs, so decode the payload directly.
          const comma = href.indexOf(',');
          const head = href.slice(0, comma), body = href.slice(comma + 1);
          text = /;base64$/i.test(head)
            ? new TextDecoder().decode(Uint8Array.from(atob(body), c => c.charCodeAt(0)))
            : decodeURIComponent(body);
        } else {
          text = await fetch(href).then(r => r.text());
        }
        return text === expected;
      }, { name, peer: receiver === pageB ? alice.webId : bob.webId }).catch(() => false);
      if (!saved) await sleep(500);
    }
    if (!saved) {
      const diag = await Promise.all([
        sender.evaluate(p => (window.proxionDesktopDirectFiles?.service || window.proxionDirectFiles)?.list?.(p)?.map(i => ({ name: i.offer?.file?.name, phase: i.phase, reason: i.reason, bytes: i.bytes })), sender === pageA ? bob.webId : alice.webId),
        receiver.evaluate(p => (window.proxionDesktopDirectFiles?.service || window.proxionDirectFiles)?.list?.(p)?.map(i => ({ name: i.offer?.file?.name, phase: i.phase, reason: i.reason, bytes: i.bytes })), receiver === pageB ? alice.webId : bob.webId),
      ]);
      throw Error('Direct DM download did not complete for ' + name + ': ' + JSON.stringify(diag));
    }
    ok('direct DM UI transfer succeeded: ' + label);
  }
  await directDmUi(pageA, pageB, () => openThread(pageA, bob.webId), () => openThread(pageB, alice.webId), 'desktop-to-browser');
  await directDmUi(pageB, pageA, () => openThread(pageB, alice.webId), () => openThread(pageA, bob.webId), 'browser-to-desktop');

  step = 'presence';
  const presA = await waitFor(pageA, () => !!document.querySelector('#message-feed .avatar-presence.online'), undefined, 40000);
  if (presA) ok('Alice sees Bob online');
  else fail('Alice never saw Bob\'s presence');
  const presB = await waitFor(pageB, () => !!document.querySelector('#message-feed .avatar-presence.online'), undefined, 40000);
  if (presB) ok('Bob sees Alice online');
  else fail('Bob never saw Alice\'s presence');

  step = 'forged';
  const forged = await fetch(alice.storageRoot + 'proxion/dm-inbox/', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ v: 1, from_webid: bob.webId, from_display_name: 'Bob', message_id: 'forged-1', content: 'xmode-forged-1', e2e: false, timestamp: new Date().toISOString() }),
  });
  if (!forged.ok) fail('could not drop the forged envelope: ' + forged.status);
  const notice = await waitFor(pageA, () => /not opened/i.test(document.getElementById('message-feed')?.innerText || ''), undefined, 30000);
  const forgedShown = (await feedText(pageA)).includes('xmode-forged-1');
  if (notice && !forgedShown) ok('a forged unsigned drop shows as unverified and is not opened');
  else fail(`forged drop: notice=${notice} shown=${forgedShown}`);

  step = 'reload';
  await pageA.reload({ waitUntil: 'load', timeout: 30000 });
  await pageA.evaluate(() => { const m = document.getElementById('onboarding-modal'); if (m) m.style.display = 'none'; });
  const kept = await waitFor(pageA, (w) => !!document.getElementById('nav-' + w), bob.webId, 30000);
  if (kept) {
    await openThread(pageA, bob.webId);
    const hist = await waitFor(pageA, () => { const t = document.getElementById('message-feed')?.innerText || ''; return t.includes('xmode-hello-1') && t.includes('xmode-reply-1'); }, undefined, 15000);
    if (hist) ok('Alice keeps the WebID thread and its history after a reload');
    else fail('history after reload: ' + JSON.stringify((await feedText(pageA)).slice(0, 300)));
  } else fail('Alice lost the WebID thread on reload');
  await waitFor(pageA, () => window.proxionCrossMode && window.proxionCrossMode.isReady(), undefined, 30000);

  step = 'block';
  await pageA.evaluate((w) => {
    const li = document.getElementById('nav-' + w);
    li.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 50 }));
  }, bob.webId);
  await pageA.waitForSelector('#sctx-block:not([hidden])', { timeout: 5000 });
  await pageA.click('#sctx-block');
  await sleep(800);
  // A malformed resource can be retained for investigation. It must neither
  // make this blocked delivery look undeleted nor be deleted to satisfy a test.
  const inbox = alice.storageRoot + 'proxion/dm-inbox/';
  const empty = await aliceSession.fetch(inbox, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '' });
  if (!empty.ok || !empty.headers.get('location')) throw Error('Could not create the retained empty fixture');
  const emptyUrl = new URL(empty.headers.get('location'), inbox).href;
  const confirmedDrops = [];
  const recordDrop = response => {
    const request = response.request();
    if (request.method() !== 'POST' || request.url() !== inbox || !response.ok()) return;
    try {
      const envelope = JSON.parse(request.postData() || '');
      const location = response.headers().location;
      if (location && envelope.e2e === true && envelope.signer && envelope.sig) {
        confirmedDrops.push({ id: envelope.message_id, url: new URL(location, inbox).href });
      }
    } catch { /* Other response kinds cannot confirm this delivery. */ }
  };
  pageB.on('response', recordDrop);
  let blockedDrop;
  try {
    if (await send(pageB, 'xmode-blocked-1') !== true) throw Error('The blocked message was not confirmed sent');
    const messageId = await pageB.evaluate(() => [...document.querySelectorAll('#message-feed .message')]
      .find(row => row.textContent.includes('xmode-blocked-1'))?.dataset.messageId);
    blockedDrop = confirmedDrops.find(row => row.id === messageId);
    if (!blockedDrop || !blockedDrop.url.startsWith(inbox)) throw Error('No confirmed signed ciphertext resource for the blocked message');
  } finally { pageB.off('response', recordDrop); }
  let blockedGone = false;
  for (let i = 0; i < 30 && !blockedGone; i++) {
    blockedGone = (await aliceSession.fetch(blockedDrop.url, { method: 'HEAD' })).status === 404;
    if (!blockedGone) await sleep(1000);
  }
  const blockedShown = (await feedText(pageA)).includes('xmode-blocked-1');
  if (!blockedShown && blockedGone) ok('after Alice blocks Bob, the exact confirmed DM resource is deleted unread');
  else {
    const listing = await (await aliceSession.fetch(alice.storageRoot + 'proxion/dm-inbox/', { headers: { Accept: 'text/turtle' } })).text();
    console.error('blocked inbox diagnostics', listing, await pageA.evaluate(() => ({ device: (window.proxionAppStorage || localStorage).getItem('proxion_identity_did'), bridge: window.proxionCrossMode?.state(), blocked: document.getElementById('settings-blocked-list')?.innerText })));
    console.error('retained envelope diagnostics', await pageA.evaluate(async () => {
      const rows = await window.proxionCrossMode.bridge.io.podReadDmDrops();
      return rows.map(({ envelope }) => ({ kind: envelope?.kind, from: envelope?.from_webid,
        to: envelope?.to_device_id, id: envelope?.message_id, keys: Object.keys(envelope || {}) }));
    }).catch(error => ({ error: error.message })));
    fail(`blocked DM: shown=${blockedShown} deleted=${blockedGone}`);
  }
  const retained = await aliceSession.fetch(emptyUrl);
  if (!retained.ok || (await retained.text()).length !== 0) throw Error('Unrelated empty resource was changed or removed');
  const hasEmptyDiagnostic = await pageA.evaluate(async () => {
    await window.proxionCrossMode.bridge.io.podReadDmDrops();
    return window.proxionInboxDiagnostics().some(row => row.reason === 'empty' && row.status === 200 && row.chars === 0);
  });
  if (!hasEmptyDiagnostic) throw Error('Retained empty resource has no content-free diagnostic');
  ok('an unrelated empty inbox resource is preserved independently of blocked-message deletion');
  if (!(await aliceSession.fetch(emptyUrl, { method: 'DELETE' })).ok) throw Error('Empty test-fixture cleanup failed');

  step = 'external-device-takeover';
  const signerUrl = alice.storageRoot + 'proxion/identity/signer.json';
  const originalSigner = await (await aliceSession.fetch(signerUrl)).json();
  const otherSigner = await (await fetch(bob.storageRoot + 'proxion/identity/signer.json')).json();
  const takeover = await aliceSession.fetch(signerUrl, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: 1, signer: otherSigner.signer, account_did: null }),
  });
  if (!takeover.ok) throw Error('External signer takeover failed: ' + takeover.status);
  if (!(await waitFor(pageA, () => window.proxionCrossMode?.state().reason === 'not_consumer', undefined, 20000)))
    throw Error('Desktop did not notice external device takeover');
  const refused = await pageA.evaluate(async url => {
    const response = await window.proxionCrossMode.bridge.fetch(url);
    return { status: response.status, error: response.error };
  }, alice.storageRoot + 'proxion/dm-inbox/');
  if (refused.status !== 409 || refused.error !== 'not_consumer') throw Error('Retired device could still read its inbox');
  ok('external pod signer takeover stops the old desktop and refuses inbox access');
  await pageA.reload({ waitUntil: 'load', timeout: 30000 });
  if (!(await waitFor(pageA, () => window.proxionCrossMode?.isReady(), undefined, 30000)))
    throw Error('Desktop could not reclaim receiving after reload');
  const reclaimedSigner = await (await aliceSession.fetch(signerUrl)).json();
  if (reclaimedSigner.signer !== originalSigner.signer) throw Error('Reload did not reclaim the original device signer');
  ok('reopening desktop explicitly reclaims the receiving role');

  if (errs.length) fail('page errors:\n    ' + errs.slice(0, 6).join('\n    '));
  else ok('no uncaught page errors on either side');

  console.log(process.exitCode ? '\nSMOKE FAILED' : '\nSMOKE PASSED');
} catch (e) {
  fail(e && e.stack ? e.stack : String(e));
  console.log('\nSMOKE FAILED');
} finally {
  await cleanup();
}
