// App lock smoke: enable -> raw IndexedDB scan (zero plaintext) -> reload ->
// locked -> wrong passphrase -> unlock -> data intact -> wipe.
// Self-spawns an isolated gateway like the other UI smokes.
//
//   node web/smoke_applock.mjs
//   PROXION_SMOKE_URL=http://127.0.0.1:PORT/ node web/smoke_applock.mjs

import { existsSync, mkdtempSync, rmSync } from 'fs';
import { spawn } from 'child_process';
import { createServer, connect } from 'net';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import puppeteer from 'puppeteer-core';

setTimeout(() => { console.error('HARD TIMEOUT'); process.exit(3); }, 180000);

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
const PASSPHRASE = 'correct horse battery staple';

const freePort = () => new Promise((res, rej) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  s.on('error', rej);
});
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
      if (Array.isArray(val)) {
        for (const item of val) await walkBlobs(item, dbName, storeName);
        return;
      }
      for (const v of Object.values(val)) await walkBlobs(v, dbName, storeName);
    }

    const dbs = await indexedDB.databases();
    for (const { name } of dbs) {
      if (!name) continue;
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

async function main() {
  const url = process.env.PROXION_SMOKE_URL || (await startGateway()).url;
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.evaluateOnNewDocument(() => {
      localStorage.setItem('proxion_display_name', 'AppLock Tester');
      localStorage.setItem('proxion_pod_setup_skipped', '1');
    });
    await page.goto(url, { waitUntil: 'load' });
    await page.waitForFunction(() => document.querySelector('.dot')?.classList.contains('online'), { timeout: 15000 });

    // Seed local DM history, a native file Blob, and a saved bookmark with MARKER
    const seeded = await page.evaluate(async marker => {
      const hist = await import('./dmhistory.js');
      const saved = await import('./saved.js');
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
      return { fileSaved };
    }, MARKER);
    assert(seeded.fileSaved === true, 'dmHistorySaveFile returned false during seeding');

    // Confirm scanner actually detects plaintext before app lock is enabled
    const preHits = await scanStorageForPlaintext(page, MARKER);
    assert(preHits.some(h => h.startsWith('idb:')), 'Pre-lock scan missed IndexedDB plaintext: ' + preHits.join(', '));
    assert(preHits.some(h => h.startsWith('idb-blob:')), 'Pre-lock scan missed IndexedDB Blob plaintext: ' + preHits.join(', '));

    // Enable app lock via Settings -> Privacy UI
    await page.click('#settings-btn');
    await page.waitForSelector('[data-settings-target="settings-sec-privacy"]', { visible: true, timeout: 10000 });
    await page.click('[data-settings-target="settings-sec-privacy"]');
    await page.type('#applock-enable-passphrase', PASSPHRASE);
    await page.type('#applock-enable-confirm', PASSPHRASE);
    await page.click('#applock-enable-btn');
    await page.waitForFunction(() => !document.getElementById('applock-on-panel')?.hidden, { timeout: 15000 });

    // Raw storage (IndexedDB, Blobs, localStorage, OPFS) must hold zero plaintext
    const hits = await scanStorageForPlaintext(page, MARKER);
    assert(hits.length === 0, 'Plaintext found in storage after enabling app lock: ' + hits.join(', '));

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

    const restored = await page.evaluate(async () => {
      const hist = await import('./dmhistory.js');
      const saved = await import('./saved.js');
      const dm = await hist.dmHistoryLoad('thread-applock');
      const nativeFile = await hist.dmHistoryGet('native:did:key:alice:applock-file');
      const sv = await saved.listSaved();
      return { dm: dm.map(m => m.content), fileB64: nativeFile?.file?.data_b64 || '', sv: sv.map(r => r.content) };
    });
    assert(restored.dm.includes(MARKER), 'DM history missing after unlock');
    assert(Buffer.from(restored.fileB64, 'base64').toString('utf8') === MARKER, 'Native file bytes missing or corrupted after unlock');
    assert(restored.sv.includes(MARKER), 'Saved bookmark missing after unlock');

    // Lock now -> Wipe local data behind confirm
    await page.click('#settings-btn');
    await page.click('[data-settings-target="settings-sec-privacy"]');
    await page.click('#applock-lock-now-btn');
    await page.waitForFunction(() => document.getElementById('app-lock-screen')?.style.display === 'flex', { timeout: 10000 });

    await page.click('#app-lock-wipe-btn');
    await page.waitForSelector('#confirm-ok', { visible: true, timeout: 10000 });
    await page.click('#confirm-ok');
    await page.waitForFunction(() => !localStorage.getItem('proxion_applock_vault'), { timeout: 15000 });

    console.log('smoke_applock PASS');
  } finally {
    await Promise.race([browser.close().catch(() => {}), sleep(2000)]);
  }
}

main().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => { cleanup(); process.exit(process.exitCode || 0); });
