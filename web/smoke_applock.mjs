// App lock smoke. App Lock is required: an existing profile with plain data and
// no lock boots to the setup screen (keyboard only, axe-checked) -> setup seals
// what was stored (raw IndexedDB/localStorage/OPFS scan finds zero plaintext) ->
// Settings has no way to turn it off -> reload -> locked -> wrong passphrase ->
// unlock -> data intact -> wipe -> the setup screen again. Marker strings for a
// display name, a peer id and a verified mark, stored plain before setup, must
// be gone from raw storage after setup, and only class (a) names stay plain.
// So must the text of a pending room post, a DM receipt, a starred GIF and
// received file bytes, from IndexedDB, Cache Storage and OPFS, and no database
// may be named after a WebID.
// Then, on a fresh profile with a virtual WebAuthn authenticator that has PRF:
// set up -> add device unlock -> require both (keyboard) -> the vault holds
// only both slots -> reload -> lock screen asks for the passphrase then the
// device (axe-checked) -> wrong passphrase refused -> unlock -> allow either.
// It does not load scripts/smoke-applock-hook.mjs: it drives the real screens.
// Self-spawns an isolated gateway like the other UI smokes.
//
//   node web/smoke_applock.mjs
//   PROXION_SMOKE_URL=http://127.0.0.1:PORT/ node web/smoke_applock.mjs

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { spawn } from 'child_process';
import { connect } from 'net';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import puppeteer from 'puppeteer-core';
import { freePort } from './scripts/ports.mjs';

setTimeout(() => { console.error('HARD TIMEOUT'); process.exit(3); }, 240000);

const CHROME = [
  process.env.PROXION_CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
].filter(Boolean).find(p => p && existsSync(p));
if (!CHROME) { console.error('No Chrome/Edge found; set PROXION_CHROME.'); process.exit(2); }

const REPO = resolve(process.cwd(), '..');
const WEB = resolve(REPO, 'web');
const MARKER = 'applock-secret-' + Math.random().toString(36).slice(2, 10);
const RAND = Math.random().toString(36).slice(2, 10);
const NAME_MARKER = 'ApplockName' + RAND;
const PEER_MARKER = 'did:key:zApplockPeer' + RAND;
const VERIFIED_MARKER = 'ApplockVerified' + RAND;
const POST_MARKER = 'ApplockPendingPost' + RAND;
const RECEIPT_MARKER = 'ApplockReceipt' + RAND;
const GIF_MARKER = 'ApplockGif' + RAND;
const FILE_MARKER = 'ApplockFileBytes' + RAND;
const WEBID_MARKER = 'applockwebid' + RAND;
const LEFTOVER_MARKERS = [POST_MARKER, RECEIPT_MARKER, GIF_MARKER, FILE_MARKER, WEBID_MARKER];
const PASSPHRASE = 'correct horse battery staple';
const AXE_PATH = resolve(WEB, 'node_modules', 'axe-core', 'axe.min.js');
const AXE_SRC = existsSync(AXE_PATH) ? readFileSync(AXE_PATH, 'utf8') : '';
const AA_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

async function axeDialog(page, selector) {
  if (!AXE_SRC) { console.log('  · axe-core not installed; dialog a11y check skipped'); return; }
  await sleep(600); // let the dialog's open transition finish
  await page.evaluate(AXE_SRC);
  const violations = await page.evaluate(async (sel, tags) => (await axe.run(document.querySelector(sel), { runOnly: { type: 'tag', values: tags } })).violations
    .map(v => `${v.id}: ${v.nodes.map(n => n.target.join(' ')).join(', ')}`), selector, AA_TAGS);
  assert(violations.length === 0, `axe violations in ${selector}: ${violations.join('; ')}`);
}
const shown = id => page => page.evaluate(i => document.getElementById(i)?.style.display === 'flex', id);

const waitForPort = (port, ms) => new Promise((res, rej) => {
  const deadline = Date.now() + ms;
  const tryOnce = () => {
    const c = connect(port, '127.0.0.1');
    c.once('connect', () => { c.destroy(); res(); });
    c.once('error', () => { c.destroy(); Date.now() > deadline ? rej(new Error(`port ${port} not up`)) : setTimeout(tryOnce, 250); });
  };
  tryOnce();
});
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const procs = [], dirs = [];
async function startGateway() {
  const httpPort = await freePort(), wsPort = await freePort();
  const dataDir = mkdtempSync(join(tmpdir(), 'proxion-applock-'));
  dirs.push(dataDir);
  const env = {
    ...process.env,
    PROXION_DATA_DIR: dataDir, PROXION_HTTP_PORT: String(httpPort), PROXION_WS_PORT: String(wsPort),
    PROXION_HOST: '127.0.0.1', PROXION_PUBLIC_URL: '', PROXION_REQUIRE_AUTH: '0',
    PROXION_CSS_URL: '', PROXION_CSS_EMAIL: '', PROXION_CSS_PASSWORD: '',
    PROXION_WEB_DIR: WEB, PROXION_LOG_LEVEL: 'WARNING',
  };
  const p = spawn('python', ['scripts/run_test_gateway.py'], { cwd: REPO, env });
  procs.push(p);
  let log = '';
  p.stdout.on('data', d => log += d); p.stderr.on('data', d => log += d);
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && !/PROXION_GATEWAY_READY/.test(log)) {
    if (p.exitCode !== null) throw new Error(`gateway exited:\n${log.slice(-600)}`);
    await sleep(250);
  }
  if (!/PROXION_GATEWAY_READY/.test(log)) throw new Error(`gateway not ready:\n${log.slice(-600)}`);
  await waitForPort(httpPort, 15000);
  return { url: `http://127.0.0.1:${httpPort}/`, httpPort, wsPort };
}

function cleanup() {
  for (const p of procs) { try { p.kill('SIGKILL'); } catch {} }
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
}

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERTION FAILED: ' + msg);
}

async function scanStorageForPlaintext(page, marker) {
  return page.evaluate(async needle => {
    const hits = [];
    const decoder = new TextDecoder('latin1');
    async function walkBlobs(val, dbName, storeName) {
      if (!val || typeof val !== 'object') return;
      if (val instanceof Blob) {
        const text = decoder.decode(await val.arrayBuffer());
        if (text.includes(needle)) hits.push(`idb-blob:${dbName}:${storeName}`);
        return;
      }
      if (val instanceof ArrayBuffer || ArrayBuffer.isView(val)) {
        if (decoder.decode(val).includes(needle)) hits.push(`idb-bytes:${dbName}:${storeName}`);
        return;
      }
      if (Array.isArray(val)) {
        for (const item of val) await walkBlobs(item, dbName, storeName);
        return;
      }
      for (const v of Object.values(val)) await walkBlobs(v, dbName, storeName);
    }

    const dbs = await indexedDB.databases();
    for (const { name } of dbs) {
      if (!name) continue;
      if (name.includes(needle)) hits.push(`idb-name:${name}`);
      const db = await new Promise((resolve, reject) => {
        const r = indexedDB.open(name);
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      for (const storeName of db.objectStoreNames) {
        const rows = await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readonly');
          const r = tx.objectStore(storeName).getAll();
          r.onsuccess = () => resolve(r.result || []);
          r.onerror = () => reject(r.error);
        });
        if (JSON.stringify(rows).includes(needle)) hits.push(`idb:${name}:${storeName}`);
        await walkBlobs(rows, name, storeName);
      }
      db.close();
    }

    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      const v = k ? localStorage.getItem(k) || '' : '';
      if (k && (k.includes(needle) || v.includes(needle))) hits.push(`ls:${k}`);
    }

    try {
      for (const cacheName of await caches.keys()) {
        if (cacheName.includes(needle)) hits.push(`cache:${cacheName}`);
        const cache = await caches.open(cacheName);
        for (const req of await cache.keys()) {
          const res = await cache.match(req);
          const text = res ? decoder.decode(await res.arrayBuffer()) : '';
          if (req.url.includes(needle) || text.includes(needle)) hits.push(`cache:${cacheName}:${req.url}`);
        }
      }
    } catch {
      // Cache Storage unavailable in this context; skip without failing.
    }

    try {
      const root = await navigator.storage.getDirectory();
      async function walkOpfs(dir, prefix) {
        for await (const [entryName, handle] of dir.entries()) {
          if (handle.kind === 'directory') {
            await walkOpfs(handle, `${prefix}${entryName}/`);
          } else if (handle.kind === 'file') {
            const text = decoder.decode(await (await handle.getFile()).arrayBuffer());
            if (text.includes(needle)) hits.push(`opfs:${prefix}${entryName}`);
          }
        }
      }
      await walkOpfs(root, '');
    } catch {
      // OPFS unavailable in this browser context; skip without failing.
    }

    return [...new Set(hits)];
  }, marker);
}

// WebAuthn needs a domain RP ID, so this phase runs on localhost rather than 127.0.0.1.
async function requireBothPhase(browser, url) {
  const origin = new URL(url);
  origin.hostname = 'localhost';
  const context = await browser.createBrowserContext();
  try {
    const page = await context.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.evaluateOnNewDocument(() => {
      if (localStorage.getItem('proxion_applock_vault')) return;
      localStorage.setItem('proxion_display_name', 'Both Smoke');
      localStorage.setItem('proxion_pod_setup_skipped', '1');
    });
    const cdp = await page.createCDPSession();
    await cdp.send('WebAuthn.enable');
    try {
      await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
        protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
        isUserVerified: true, automaticPresenceSimulation: true, hasPrf: true,
      } });
    } catch (err) {
      throw new Error('virtual authenticator with PRF unavailable in this browser: ' + err.message);
    }
    const vaultKinds = () => page.evaluate(() => (JSON.parse(localStorage.getItem('proxion_applock_vault') || 'null')?.slots || []).map(s => s.kind).sort());

    await page.goto(origin.href, { waitUntil: 'load' });
    await page.waitForFunction(() => document.getElementById('app-lock-setup-screen')?.style.display === 'flex', { timeout: 15000 });
    await page.focus('#app-lock-setup-passphrase');
    await page.keyboard.type(PASSPHRASE);
    await page.keyboard.press('Tab');
    await page.keyboard.type(PASSPHRASE);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.getElementById('app-lock-setup-screen')?.style.display === 'none', { timeout: 20000 });

    await page.click('#settings-btn');
    await page.waitForSelector('[data-settings-target="settings-sec-privacy"]', { visible: true, timeout: 10000 });
    await page.click('[data-settings-target="settings-sec-privacy"]');
    assert(await page.evaluate(() => document.getElementById('applock-both-fields').hidden), 'require-both offered without a device unlock');
    await page.click('#applock-add-device-btn');
    await page.waitForFunction(() => !document.getElementById('applock-both-fields').hidden, { timeout: 15000 });
    assert(JSON.stringify(await vaultKinds()) === '["passphrase","prf"]', 'device unlock was not added: ' + JSON.stringify(await vaultKinds()));

    // Keyboard only: type the passphrase and press Enter; the device answers.
    await page.focus('#applock-both-passphrase');
    await page.keyboard.type(PASSPHRASE);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.getElementById('applock-both-off-btn').hidden, { timeout: 20000 });
    assert(JSON.stringify(await vaultKinds()) === '["both"]', 'vault after require-both should hold only a both slot: ' + JSON.stringify(await vaultKinds()));
    const panel = await page.evaluate(() => ({
      add: document.getElementById('applock-add-device-btn').hidden,
      change: document.getElementById('applock-change-form').hidden,
      focused: document.activeElement?.id,
    }));
    assert(panel.add && panel.change, 'single-factor controls still shown while both are required');
    assert(panel.focused === 'applock-both-off-btn', 'focus did not move to the switch back, got ' + panel.focused);
    await axeDialog(page, '#settings-applock-card');
    await page.keyboard.press('Escape');

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.getElementById('app-lock-screen')?.style.display === 'flex', { timeout: 15000 });
    const screen = await page.evaluate(() => ({
      device: document.getElementById('app-lock-device-btn').hidden,
      hint: !document.getElementById('app-lock-both-hint').hidden,
      focused: document.activeElement?.id,
      described: document.getElementById('app-lock-passphrase').getAttribute('aria-describedby'),
    }));
    assert(screen.device && screen.hint, 'lock screen should hide the device-only button and show the both hint');
    assert(screen.focused === 'app-lock-passphrase', 'lock screen should focus the passphrase, got ' + screen.focused);
    assert(screen.described === 'app-lock-both-hint app-lock-error', 'passphrase field not described by the hint: ' + screen.described);
    await axeDialog(page, '#app-lock-screen');

    await page.keyboard.type('wrong-passphrase-here');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => (document.getElementById('app-lock-error')?.textContent || '').length > 0, { timeout: 15000 });
    assert(await shown('app-lock-screen')(page), 'wrong passphrase with the device unlocked the app');
    await page.evaluate(() => { document.getElementById('app-lock-passphrase').value = ''; });
    await page.focus('#app-lock-passphrase');
    await page.keyboard.type(PASSPHRASE);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.getElementById('app-lock-screen')?.style.display === 'none', { timeout: 20000 });

    // Back to either one, which also needs both.
    await page.click('#settings-btn');
    await page.waitForSelector('[data-settings-target="settings-sec-privacy"]', { visible: true, timeout: 10000 });
    await page.click('[data-settings-target="settings-sec-privacy"]');
    await page.focus('#applock-both-passphrase');
    await page.keyboard.type(PASSPHRASE);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.getElementById('applock-both-on-btn').hidden, { timeout: 20000 });
    assert(JSON.stringify(await vaultKinds()) === '["passphrase","prf"]', 'vault after allow-either: ' + JSON.stringify(await vaultKinds()));
    console.log('  · require-both: PRF virtual authenticator round trip ok');
  } finally {
    await context.close().catch(() => {});
  }
}

async function main() {
  const url = process.env.PROXION_SMOKE_URL || (await startGateway()).url;
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    // Argon2id should run as wasm in a throwaway Worker: one Worker per
    // derivation, each terminated, and the module served under the real CSP.
    const argon2 = { workers: 0, destroyed: 0, wasm: [] };
    page.on('workercreated', w => { if (w.url().endsWith('/argon2-worker.js')) argon2.workers++; });
    page.on('workerdestroyed', w => { if (w.url().endsWith('/argon2-worker.js')) argon2.destroyed++; });
    page.on('response', r => { if (r.url().endsWith('/argon2.wasm')) argon2.wasm.push(r.status()); });
    page.on('console', m => { if (m.text().includes('Argon2 wasm unavailable')) argon2.fallback = m.text(); });
    await page.evaluateOnNewDocument((name) => {
      if (localStorage.getItem('proxion_applock_vault')) return;
      localStorage.setItem('proxion_display_name', name);
      localStorage.setItem('proxion_pod_setup_skipped', '1');
    }, NAME_MARKER);

    // An existing profile from before App Lock was required: plain DM history,
    // a native file Blob, a saved bookmark and room keyrings, and no vault.
    // Seeded from a same-origin page that is not the app, so nothing locks them.
    await page.goto(new URL('locales/en.json', url).href, { waitUntil: 'load' });
    const seeded = await page.evaluate(async (marker, peer, verified) => {
      const hist = await import('/dmhistory.js');
      const saved = await import('/saved.js');
      await hist.dmHistorySave({
        message_id: 'm-applock-1',
        thread_id: 'thread-applock',
        from_webid: 'did:key:alice',
        content: marker,
        timestamp: new Date().toISOString(),
      });
      const bytes = new TextEncoder().encode(marker);
      const fileSaved = await hist.dmHistorySaveFile({
        message_id: 'native:did:key:alice:applock-file',
        thread_id: 'thread-applock',
        from_webid: 'did:key:alice',
        content: '📎 applock.txt',
        timestamp: new Date().toISOString(),
        file: { filename: 'applock.txt', mime_type: 'text/plain', size: bytes.length },
      }, new Blob([bytes]));
      await saved.toggleSaved({
        id: 'm-applock-1',
        thread_id: 'thread-applock',
        from_name: 'Alice',
        content: marker,
      });
      localStorage.setItem('proxion_room_e2e:https://pod.example/rooms/' + marker + '/', '1');
      localStorage.setItem('proxion_nroom_e2e:' + marker, JSON.stringify({ e2e: 1, owner: 'did:key:' + marker, epoch: 1, wraps: {} }));
      // A contact, its key and the verified mark, as stored before sealing.
      localStorage.setItem('proxion_e2e_peer_pub_' + peer, verified);
      localStorage.setItem('proxion_e2e_verified_' + peer, verified);
      localStorage.setItem('proxion_hidden_dms', JSON.stringify([peer]));
      return { fileSaved, vault: localStorage.getItem('proxion_applock_vault') };
    }, MARKER, PEER_MARKER, VERIFIED_MARKER);

    // The stores sealed since: a room post waiting for its pod write, a DM
    // receipt, a starred GIF, received file bytes, and a database named after
    // a WebID as account databases were before.
    const leftovers = await page.evaluate(async (post, receipt, gif, file, webMarker) => {
      const pq = await import('/podqueue.js');
      const receipts = await import('/dm-receipts.js');
      const gifs = await import('/gifs.js');
      const dfdb = await import('/direct-file-db.js');
      const queued = await pq.podQueueAdd({ message_id: 'pq-applock', room_id: 'room-applock', msg: { content: post } });
      const remembered = await receipts.createDmReceiptStore().remember(JSON.stringify(['gateway', 'did:key:z' + receipt, 'dev']), 'c'.repeat(64),
        `https://pod.example/${receipt}/proxion/dm-inbox/drop`);
      const starred = await gifs.saveFavorite({ filename: gif + '.gif', mime: 'image/gif', data_b64: btoa('GIF89a'), localOnly: true });
      await dfdb.directFileTransaction(indexedDB, 'checkpoint_chunks', 'readwrite', (os, done) => {
        os.put({ key: JSON.stringify(['applock', 0]), transfer: 'applock', sessionId: 'applock', index: 0, digest: 'd', bytes: new TextEncoder().encode(file).buffer });
        done(true);
      });
      const webId = `https://pod.example/${webMarker}/profile/card#me`;
      await new Promise((resolve, reject) => {
        const r = indexedDB.open('proxion-saved-messages::' + webId, 1);
        r.onupgradeneeded = () => r.result.createObjectStore('saved', { keyPath: 'id' });
        r.onsuccess = () => {
          const tx = r.result.transaction('saved', 'readwrite');
          tx.objectStore('saved').put({ id: 'webid-saved', content: post, addedAt: 1 });
          tx.oncomplete = () => { r.result.close(); resolve(); };
          tx.onerror = () => reject(tx.error);
        };
        r.onerror = () => reject(r.error);
      });
      return { queued, remembered, starred };
    }, POST_MARKER, RECEIPT_MARKER, GIF_MARKER, FILE_MARKER, WEBID_MARKER);
    assert(leftovers.queued && leftovers.remembered && leftovers.starred === 'saved', 'Seeding the sealed-since stores failed: ' + JSON.stringify(leftovers));
    for (const marker of LEFTOVER_MARKERS) {
      assert((await scanStorageForPlaintext(page, marker)).length > 0, 'Pre-lock scan missed marker ' + marker);
    }
    const dbNames = () => page.evaluate(async () => (await indexedDB.databases()).map(d => d.name));
    assert((await dbNames()).some(n => n.includes(WEBID_MARKER)), 'Pre-lock database list missed the WebID-named database');
    assert(seeded.fileSaved === true, 'dmHistorySaveFile returned false during seeding');
    assert(!seeded.vault, 'profile already had a vault before setup');

    // Confirm scanner actually detects plaintext before app lock is set up
    const preHits = await scanStorageForPlaintext(page, MARKER);
    assert(preHits.some(h => h.startsWith('idb:')), 'Pre-lock scan missed IndexedDB plaintext: ' + preHits.join(', '));
    assert(preHits.some(h => h.startsWith('idb-blob:')), 'Pre-lock scan missed IndexedDB Blob plaintext: ' + preHits.join(', '));
    assert(preHits.some(h => h.startsWith('ls:')), 'Pre-lock scan missed localStorage plaintext: ' + preHits.join(', '));
    for (const marker of [NAME_MARKER, PEER_MARKER, VERIFIED_MARKER]) {
      assert((await scanStorageForPlaintext(page, marker)).some(h => h.startsWith('ls:')), 'Pre-lock scan missed marker ' + marker);
    }

    // The app boots to the required setup screen, before the gateway connects.
    await page.goto(url, { waitUntil: 'load' });
    await page.waitForFunction(() => document.getElementById('app-lock-setup-screen')?.style.display === 'flex', { timeout: 15000 });
    const gate = await page.evaluate(() => ({
      focused: document.activeElement?.id,
      online: !!document.querySelector('.dot')?.classList.contains('online'),
      persistent: document.getElementById('app-lock-setup-screen').hasAttribute('data-modal-persistent'),
      rule: document.getElementById('app-lock-setup-rule')?.textContent || '',
    }));
    assert(gate.focused === 'app-lock-setup-passphrase', 'setup screen should focus the passphrase field, got ' + gate.focused);
    assert(!gate.online, 'gateway connected before App Lock setup');
    assert(gate.persistent && gate.rule.length > 0, 'setup screen missing persistence or the passphrase rule');
    await axeDialog(page, '#app-lock-setup-screen');

    // Escape does not dismiss it.
    await page.keyboard.press('Escape');
    assert(await shown('app-lock-setup-screen')(page), 'Escape closed the required setup screen');

    // Keyboard only: a too-short passphrase is refused with an announced error.
    await page.keyboard.type('short');
    await page.keyboard.press('Tab');
    await page.keyboard.type('short');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => (document.getElementById('app-lock-setup-error')?.textContent || '').length > 0, { timeout: 5000 });
    assert(await page.evaluate(() => document.getElementById('app-lock-setup-error').getAttribute('role') === 'alert'), 'setup error is not announced');
    assert(await page.evaluate(() => !localStorage.getItem('proxion_applock_vault')), 'short passphrase created a vault');

    await page.evaluate(() => { for (const id of ['app-lock-setup-passphrase', 'app-lock-setup-confirm']) document.getElementById(id).value = ''; });
    await page.focus('#app-lock-setup-passphrase');
    await page.keyboard.type(PASSPHRASE);
    await page.keyboard.press('Tab');
    await page.keyboard.type(PASSPHRASE);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.getElementById('app-lock-setup-screen')?.style.display === 'none', { timeout: 20000 });
    await page.waitForFunction(() => document.querySelector('.dot')?.classList.contains('online'), { timeout: 15000 });

    // Raw storage (IndexedDB, Blobs, localStorage, OPFS) must hold zero plaintext
    const hits = await scanStorageForPlaintext(page, MARKER);
    assert(hits.length === 0, 'Plaintext found in storage after App Lock setup: ' + hits.join(', '));
    for (const marker of [NAME_MARKER, PEER_MARKER, VERIFIED_MARKER, ...LEFTOVER_MARKERS]) {
      const found = await scanStorageForPlaintext(page, marker);
      assert(found.length === 0, `Marker ${marker} readable after App Lock setup: ${found.join(', ')}`);
    }
    const namesAfter = await dbNames();
    const named = namesAfter.filter(n => n.includes(WEBID_MARKER) || n.includes('://') || /::did:/.test(n));
    assert(named.length === 0, 'Database names still carry a WebID: ' + named.join(', '));
    assert(namesAfter.some(n => n.startsWith('proxion-saved-messages::~') && !n.endsWith('~pending')), 'WebID-named database was not moved to a tagged name: ' + namesAfter.join(', '));
    // Only class (a) names stay plain in localStorage; identity keys are sealed seeds.
    const plainLeft = await page.evaluate(async () => {
      const { isPlainKey, SEALED_LOCAL_PREFIX } = await import('/sealed-local.js');
      const out = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && !k.startsWith(SEALED_LOCAL_PREFIX) && !isPlainKey(k)) out.push(k);
      }
      return out;
    });
    assert(plainLeft.length === 0, 'Names outside class (a) still plain: ' + plainLeft.join(', '));
    const keyRows = await page.evaluate(async () => {
      const rows = [];
      for (const [db, store] of [['proxion-identity', 'keys'], ['proxion-e2e-keys', 'keys']]) {
        const conn = await new Promise((res, rej) => { const r = indexedDB.open(db); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
        if (!conn.objectStoreNames.contains(store)) { conn.close(); continue; }
        const all = await new Promise((res, rej) => { const r = conn.transaction(store).objectStore(store).getAll(); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
        conn.close();
        for (const row of all) rows.push({ db, sealed: !!row && typeof row === 'object' && typeof row.sealed === 'string', crypto: !!row && Object.values(row).some(v => v instanceof CryptoKey) });
      }
      return rows;
    });
    assert(keyRows.filter(r => r.db === 'proxion-identity').length === 1, 'No device identity was stored');
    assert(keyRows.every(r => r.sealed && !r.crypto), 'Identity key records are not all sealed seeds: ' + JSON.stringify(keyRows));

    // Settings: the lock is on, and there is no control that turns it off.
    await page.click('#settings-btn');
    await page.waitForSelector('[data-settings-target="settings-sec-privacy"]', { visible: true, timeout: 10000 });
    await page.click('[data-settings-target="settings-sec-privacy"]');
    const settings = await page.evaluate(() => ({
      on: document.getElementById('applock-on-panel') && !document.getElementById('applock-on-panel').hidden,
      off: !!document.getElementById('applock-disable-btn') || !!document.getElementById('applock-enable-form'),
    }));
    assert(settings.on && !settings.off, 'Settings should show the lock as on with no way to turn it off');
    await page.keyboard.press('Escape');

    // Room keyrings in localStorage must have no unsealed prefixes and sealed values must start with pxl1.
    const keyringCheck = await page.evaluate(() => {
      const plainKeys = [];
      const badSealed = [];
      let sealedCount = 0;
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k) continue;
        if (k.startsWith('proxion_nroom_e2e:') || k.startsWith('proxion_room_e2e:')) plainKeys.push(k);
        if (k.startsWith('proxion_nroom_e2e_s:') || k.startsWith('proxion_room_e2e_s:')) {
          sealedCount++;
          const v = localStorage.getItem(k) || '';
          if (!v.startsWith('pxl1.')) badSealed.push(k);
        }
      }
      return { plainKeys, badSealed, sealedCount };
    });
    assert(keyringCheck.plainKeys.length === 0, 'Unsealed room keyring keys present: ' + keyringCheck.plainKeys.join(', '));
    assert(keyringCheck.badSealed.length === 0, 'Sealed room keyring keys missing pxl1. prefix: ' + keyringCheck.badSealed.join(', '));
    if (keyringCheck.sealedCount === 0) console.log('  · no room keyrings present; prefix check vacuous');

    // Reload -> must show lock screen before opening stores
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.getElementById('app-lock-screen')?.style.display === 'flex', { timeout: 15000 });
    await axeDialog(page, '#app-lock-screen');
    await page.keyboard.press('Escape');
    assert(await shown('app-lock-screen')(page), 'Escape closed the lock screen');

    // Wrong passphrase stays locked with error
    await page.type('#app-lock-passphrase', 'wrong-passphrase');
    await page.click('#app-lock-submit');
    await page.waitForFunction(() => (document.getElementById('app-lock-error')?.textContent || '').length > 0, { timeout: 10000 });
    const stillLocked = await page.evaluate(() => document.getElementById('app-lock-screen')?.style.display === 'flex');
    assert(stillLocked, 'Lock screen should remain visible after wrong passphrase');

    // Correct passphrase unlocks and restores data
    await page.evaluate(() => { document.getElementById('app-lock-passphrase').value = ''; });
    await page.type('#app-lock-passphrase', PASSPHRASE);
    await page.click('#app-lock-submit');
    await page.waitForFunction(() => document.getElementById('app-lock-screen')?.style.display === 'none', { timeout: 15000 });
    for (let i = 0; i < 20 && argon2.destroyed < argon2.workers; i++) await sleep(100);
    assert(argon2.workers >= 2 && argon2.destroyed === argon2.workers && !argon2.fallback,
      'Argon2 wasm Workers not used, not terminated or fell back: ' + JSON.stringify(argon2));
    console.log('  · Argon2id ran in ' + argon2.workers + ' wasm Workers, all terminated; argon2.wasm responses ' + JSON.stringify(argon2.wasm));
    // Only the Worker's CSP allows WebAssembly: the page itself must be refused.
    const pageWasm = await page.evaluate(async () => {
      const bytes = await (await fetch('./argon2.wasm')).arrayBuffer();
      try { await WebAssembly.instantiate(bytes, {}); return 'compiled'; } catch (e) { return e.name + ': ' + e.message; }
    });
    assert(/CompileError|EvalError/.test(pageWasm) && /Content Security Policy|wasm-unsafe-eval/i.test(pageWasm),
      'The page compiled WebAssembly; its CSP should refuse: ' + pageWasm);
    console.log('  · page WebAssembly refused by CSP: ' + pageWasm.slice(0, 90));

    const restored = await page.evaluate(async () => {
      const hist = await import('./dmhistory.js');
      const saved = await import('./saved.js');
      const dm = await hist.dmHistoryLoad('thread-applock');
      const nativeFile = await hist.dmHistoryGet('native:did:key:alice:applock-file');
      const sv = await saved.listSaved();
      const pq = await import('./podqueue.js');
      const gifs = await import('./gifs.js');
      // Unlock reseals stores in the background; the sealed queue can read empty
      // for a moment on a slow runner. Wait for it, never for longer than 15s.
      for (let i = 0; i < 60 && !(await pq.podQueueList()).length; i++) await new Promise(r => setTimeout(r, 250));
      return { dm: dm.map(m => m.content), fileB64: nativeFile?.file?.data_b64 || '', sv: sv.map(r => r.content),
        pq: (await pq.podQueueList()).map(r => r.msg?.content), gifs: (await gifs.listFavorites()).map(r => r.filename) };
    });
    assert(restored.pq.includes(POST_MARKER), 'Pending room post missing after unlock: ' + JSON.stringify(restored.pq));
    assert(restored.gifs.includes(GIF_MARKER + '.gif'), 'Starred GIF missing after unlock: ' + JSON.stringify(restored.gifs));
    assert(restored.dm.includes(MARKER), 'DM history missing after unlock');
    assert(Buffer.from(restored.fileB64, 'base64').toString('utf8') === MARKER, 'Native file bytes missing or corrupted after unlock');
    assert(restored.sv.includes(MARKER), 'Saved bookmark missing after unlock');
    const sealedBack = await page.evaluate(async (peer) => {
      const { appStorage } = await import('/sealed-local.js');
      const e2e = await import('/e2e.js');
      return { name: appStorage.getItem('proxion_display_name'), verified: e2e.isPeerVerified(peer) };
    }, PEER_MARKER);
    assert(sealedBack.name === NAME_MARKER, 'Display name not readable after unlock: ' + sealedBack.name);
    assert(sealedBack.verified === true, 'Verified mark lost after unlock');

    // Lock now: first verify App Lock layers sit above every modal and toast,
    // and that open sensitive dialogs (recovery kit with its code, copy modal,
    // lightbox) close and clear their secrets before the lock screen shows.
    const zCheck = await page.evaluate(() => {
      const zOf = (id) => parseInt(getComputedStyle(document.getElementById(id)).zIndex, 10) || 0;
      const lockZ = zOf('app-lock-screen');
      const setupZ = zOf('app-lock-setup-screen');
      const below = ['settings-modal', 'key-backup-modal', 'recovery-kit-modal', 'key-restore-modal',
        'device-link-modal', 'copy-modal', 'lightbox', 'confirm-modal', 'toast-container'];
      const bad = below.filter((id) => zOf(id) >= lockZ || zOf(id) >= setupZ).map((id) => `${id}:${zOf(id)}`);
      return { lockZ, setupZ, bad };
    });
    assert(zCheck.bad.length === 0, `App Lock layer (${zCheck.lockZ}/${zCheck.setupZ}) not above: ${zCheck.bad.join(', ')}`);

    await page.click('#settings-btn');
    await page.waitForSelector('[data-settings-target="settings-sec-backup"]', { visible: true, timeout: 10000 });
    await page.click('[data-settings-target="settings-sec-backup"]');
    await page.waitForFunction(() => document.querySelector('.dot')?.classList.contains('online'), { timeout: 15000 });
    await page.evaluate(() => document.getElementById('settings-backup-btn')?.click());
    await page.waitForFunction(() => document.getElementById('recovery-kit-modal')?.style.display === 'flex'
      && (document.getElementById('recovery-code-display')?.textContent || '').length > 0, { timeout: 10000 });
    await page.evaluate(() => {
      const copy = document.getElementById('copy-modal');
      const ta = document.getElementById('copy-modal-text');
      if (ta) ta.value = 'sensitive-copy-secret';
      if (copy) copy.style.display = 'flex';
      const lb = document.getElementById('lightbox');
      const img = document.getElementById('lightbox-img');
      if (img) img.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
      if (lb) lb.style.display = 'flex';
      document.getElementById('applock-lock-now-btn')?.click();
    });
    await page.waitForFunction(() => document.getElementById('app-lock-screen')?.style.display === 'flex', { timeout: 10000 });
    const afterLock = await page.evaluate(() => {
      const screen = document.getElementById('app-lock-screen');
      const center = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
      return {
        recoveryHidden: document.getElementById('recovery-kit-modal')?.style.display === 'none',
        recoveryCode: document.getElementById('recovery-code-display')?.textContent || '',
        copyHidden: document.getElementById('copy-modal')?.style.display === 'none',
        copyVal: document.getElementById('copy-modal-text')?.value || '',
        lightboxHidden: document.getElementById('lightbox')?.style.display === 'none',
        lightboxSrc: document.getElementById('lightbox-img')?.getAttribute('src'),
        centerInLock: !!(center && screen && screen.contains(center)),
      };
    });
    assert(afterLock.recoveryHidden && afterLock.recoveryCode === '', 'recovery-kit modal or code left open on lock: ' + JSON.stringify(afterLock));
    assert(afterLock.copyHidden && afterLock.copyVal === '', 'copy modal or text left open on lock: ' + JSON.stringify(afterLock));
    assert(afterLock.lightboxHidden && !afterLock.lightboxSrc, 'lightbox or image left open on lock: ' + JSON.stringify(afterLock));
    assert(afterLock.centerInLock, 'App Lock screen is not the element at viewport centre: ' + JSON.stringify(afterLock));

    await page.click('#app-lock-wipe-btn');
    await page.waitForSelector('#confirm-ok', { visible: true, timeout: 10000 });
    const confirmOnTop = await page.evaluate(() => {
      const confirm = document.getElementById('confirm-modal');
      const center = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
      return !!(center && confirm && confirm.contains(center));
    });
    assert(confirmOnTop, 'wipe confirm did not paint above #app-lock-screen');
    assert(await page.evaluate(() => document.getElementById('confirm-ok')?.disabled === true), 'wipe confirm should require the confirmation checkbox first');
    await page.click('#confirm-check');
    await page.waitForFunction(() => document.getElementById('confirm-ok')?.disabled === false, { timeout: 5000 });
    await page.click('#confirm-ok');
    await page.waitForFunction(() => !localStorage.getItem('proxion_applock_vault'), { timeout: 15000 });

    // Erased: the next boot asks for a new App Lock.
    await page.waitForFunction(() => document.getElementById('app-lock-setup-screen')?.style.display === 'flex', { timeout: 20000 });

    await requireBothPhase(browser, url);

    console.log('smoke_applock PASS');
  } finally {
    await Promise.race([browser.close().catch(() => {}), sleep(2000)]);
  }
}

main().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => { cleanup(); process.exit(process.exitCode || 0); });
