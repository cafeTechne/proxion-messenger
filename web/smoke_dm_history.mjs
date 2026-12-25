import { dmOutboxJourney } from './scripts/dm-outbox-journey.mjs';
import { historyTranscriptJourney } from './scripts/history-transcript-journey.mjs';
// E2E DM history smoke — proves DMs stay readable after reload/reopen.
//
// DMs are E2E (forward Double Ratchet), so the server holds only ciphertext the
// ratchet can't re-decrypt; without the local plaintext cache (dmhistory.js), a
// reopened E2E DM shows "[could not decrypt]". Reuses the two-gateway federation
// flow (Alice@A + Bob@B, real cross-gateway handshake + E2E DM), then RELOADS Bob
// and reopens the DM and asserts the message is still plaintext.
//
//   node web/smoke_dm_history.mjs    (spawns both gateways; needs python + chrome)
//
// Exit 0 = the E2E DM was still readable plaintext after Bob reloaded + reopened.
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { spawn } from 'child_process';
import { connect } from 'net';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { freePort } from './scripts/ports.mjs';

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
const MSG = 'dmhist-' + Math.random().toString(36).slice(2, 7);

const waitForPort = (port, ms) => new Promise((res, rej) => {
  const deadline = Date.now() + ms;
  const tryOnce = () => {
    const c = connect(port, '127.0.0.1');
    c.once('connect', () => { c.destroy(); res(); });
    c.once('error', () => { c.destroy(); Date.now() > deadline ? rej(new Error(`port ${port} not up`)) : setTimeout(tryOnce, 300); });
  };
  tryOnce();
});
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const procs = [], dirs = [];
async function startGateway(name) {
  const httpPort = await freePort(), wsPort = await freePort();
  const dataDir = mkdtempSync(join(tmpdir(), `proxion-fed-${name}-`));
  dirs.push(dataDir);
  const env = {
    ...process.env,
    PROXION_DATA_DIR: dataDir, PROXION_HTTP_PORT: String(httpPort), PROXION_WS_PORT: String(wsPort),
    PROXION_HOST: '127.0.0.1', PROXION_PUBLIC_URL: '', PROXION_REQUIRE_AUTH: '0',
    PROXION_CSS_URL: '', PROXION_CSS_EMAIL: '', PROXION_CSS_PASSWORD: '',
    PROXION_ALLOW_PRIVATE_RELAY: '1', PROXION_WEB_DIR: WEB,
    // Test gateways run plain http on 127.0.0.1 (no self-signed-cert cross-talk).
    // Federation mutations enforce HTTPS by default; opt out for loopback http.
    PROXION_ALLOW_INSECURE_FEDERATION: '1',
    PROXION_LOG_LEVEL: process.env.PROXION_LOG_LEVEL || 'INFO',
  };
  const p = spawn('python', ['scripts/run_test_gateway.py'], { cwd: REPO, env });
  procs.push(p);
  let log = '';
  p._log = () => log;                       // expose for diagnostics
  p.stdout.on('data', d => log += d); p.stderr.on('data', d => log += d);
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && !/PROXION_GATEWAY_READY/.test(log)) {
    if (p.exitCode !== null) throw new Error(`${name} gateway exited:\n${log.slice(-600)}`);
    await sleep(300);
  }
  if (!/PROXION_GATEWAY_READY/.test(log)) throw new Error(`${name} not ready:\n${log.slice(-600)}`);
  await waitForPort(httpPort, 15000);
  return { url: `http://127.0.0.1:${httpPort}/`, httpPort, wsPort };
}

async function openClient(browser, url, label) {
  const page = await browser.newPage();
  page._console = [];
  page.on('console', m => page._console.push(`${m.type()}: ${m.text()}`));
  page.on('pageerror', e => { pageErrors.push(`${label}: ${e.stack || e.message}`); page._console.push('PAGEERR: ' + e.message); console.error(`  [${label}] pageerror: ${e.stack || e.message}`); });
  // Start as an onboarded user. Hiding the onboarding dialog is not enough:
  // the app reopens it on connect, and the page behind an open dialog is inert.
  await page.evaluateOnNewDocument((n) => {
    try { localStorage.setItem('proxion_display_name', n); localStorage.setItem('proxion_pod_setup_skipped', '1'); } catch { /* storage off */ }
  }, label);
  await page.goto(url, { waitUntil: 'load', timeout: 20000 });
  await page.evaluate(() => { const m = document.getElementById('onboarding-modal'); if (m) m.style.display = 'none'; });
  await page.waitForFunction(() => document.querySelector('.dot')?.classList.contains('online'), { timeout: 15000 });
  return page;
}

let step = 'init';
// An uncaught exception in any page fails the run, even if every step passed.
const pageErrors = [];
let browser = null;
const fail = (m) => { console.error(`  ✗ [${step}] ${m}`); process.exitCode = 1; };
try {
  step = 'spawn-gateways';
  const [A, B] = [await startGateway('alice'), await startGateway('bob')];

  browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--ignore-certificate-errors', '--no-sandbox', '--disable-gpu'],
  });

  step = 'connect-both';
  const alice = await openClient(browser, A.url, 'alice');
  const bob = await openClient(browser, B.url, 'bob');

  step = 'get-bob-address';
  // Trigger address fetch (settings sends get_my_address), then read it.
  await bob.evaluate(() => document.getElementById('settings-btn')?.click());
  const bobAddr = await bob.waitForFunction(
    () => window.proxionAddress || (window.proxionAppStorage || localStorage).getItem('proxion_my_address'),
    { timeout: 10000 }).then(h => h.jsonValue()).catch(() => null);
  await bob.evaluate(() => { const m = document.getElementById('settings-modal'); if (m) m.style.display = 'none'; });
  if (!bobAddr || !bobAddr.includes('@')) { fail(`could not read Bob's Proxion address (got: ${bobAddr})`); throw new Error('no bob addr'); }
  console.log(`  · Bob address: ${bobAddr.slice(0, 48)}…`);

  step = 'alice-add-peer';
  await alice.evaluate(() => document.getElementById('add-peer-btn').click());
  await alice.waitForFunction(() => {
    const m = document.getElementById('add-peer-modal'); return m && getComputedStyle(m).display !== 'none';
  }, { timeout: 5000 });
  await alice.type('#add-peer-input', bobAddr);
  await alice.evaluate(() => document.getElementById('add-peer-submit-btn').click());

  step = 'bob-accept-request';
  await bob.waitForFunction(() => document.querySelector('#friend-request-list li [data-fr-action="accept"]'),
    { timeout: 20000 }).catch(async () => {
      fail('friend request never arrived at Bob (cross-gateway relay)');
      const err = await alice.evaluate(() => document.getElementById('add-peer-error')?.textContent || '(none)');
      console.error(`  · Alice add-peer-error: "${err}"`);
      const rx = /discover|friend|relay|post|ssrf|error|403|refused|denied|unreach|target/i;
      const pick = (log) => (log || '').split('\n').filter(l => rx.test(l)).slice(-12).map(l => '    ' + l).join('\n') || '    (no matching lines)';
      console.error(`  · Alice GW relevant:\n${pick(procs[0]._log())}`);
      console.error(`  · Bob GW relevant:\n${pick(procs[1]._log())}`);
      const inp = await alice.evaluate(() => document.getElementById('add-peer-input')?.value || '(empty)');
      console.error(`  · Alice add-peer-input value: "${inp}"`);
      console.error(`  · Alice console tail:\n${alice._console.slice(-10).map(l => '    ' + l).join('\n')}`);
      console.error(`  · Bob console tail:\n${bob._console.slice(-10).map(l => '    ' + l).join('\n')}`);
      const rx2 = /invite|friend|pending|relay|deliver|mailbox|forward|target|resolve/i;
      const pick2 = (log) => (log || '').split('\n').filter(l => rx2.test(l)).slice(-15).map(l => '    ' + l).join('\n') || '    (none)';
      console.error(`  · Alice GW invite/friend:\n${pick2(procs[0]._log())}`);
      console.error(`  · Bob GW invite/friend:\n${pick2(procs[1]._log())}`);
    });
  if (process.exitCode) throw new Error('stop');
  await bob.evaluate(() => document.querySelector('#friend-request-list li [data-fr-action="accept"]').click());

  step = 'bob-open-dm';
  // Bob must be *viewing* the DM thread, else an incoming relay DM is just an
  // unread badge on an inactive thread, not feed content.
  await bob.waitForFunction(() => document.querySelector('#dm-list li.dm-item'),
    { timeout: 20000 }).catch(() => fail('Alice never appeared as a contact/DM on Bob after acceptance'));
  if (process.exitCode) throw new Error('stop');
  await sleep(500);
  await bob.evaluate(() => (document.querySelector('#dm-list li.dm-item')).click());
  await bob.waitForFunction(() => {
    const h = document.getElementById('chat-header-name'); return h && !/welcome/i.test(h.textContent || '');
  }, { timeout: 8000 }).catch(() => fail('Bob could not open the DM thread with Alice'));
  if (process.exitCode) throw new Error('stop');

  step = 'alice-open-dm';
  // After acceptance + cert exchange, Bob shows up as a contact/DM on Alice's side.
  await alice.waitForFunction(() => document.querySelector('#dm-list li.dm-item'),
    { timeout: 20000 }).catch(() => fail('Bob never appeared as a contact/DM on Alice after acceptance'));
  if (process.exitCode) throw new Error('stop');
  await sleep(500);
  await alice.evaluate(() => (document.querySelector('#dm-list li.dm-item')).click());
  // Wait until a DM thread is actually open (header leaves "Welcome").
  await alice.waitForFunction(() => {
    const h = document.getElementById('chat-header-name'); return h && !/welcome/i.test(h.textContent || '');
  }, { timeout: 8000 }).catch(() => fail('clicking Bob did not open a DM thread (header stayed "Welcome")'));
  if (process.exitCode) {
    const hdr = await alice.evaluate(() => document.getElementById('chat-header-name')?.textContent);
    const cl = await alice.evaluate(() => document.getElementById('contacts-list')?.innerHTML?.slice(0,200) || '');
    const dl = await alice.evaluate(() => document.getElementById('dm-list')?.innerHTML?.slice(0,200) || '');
    console.error(`  · header="${hdr}"  contacts-list="${cl}"  dm-list="${dl}"`);
    throw new Error('stop');
  }

  step = 'inject-history-failure';
  await bob.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    window.__historyFailures = 0;
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === 'messages') {
        window.__historyFailures++;
        throw new DOMException('gateway history interruption', 'QuotaExceededError');
      }
      return put.apply(this, args);
    };
  });

  step = 'alice-send-dm';
  await sleep(300);
  await alice.focus('#message-input');
  await alice.type('#message-input', MSG);
  await alice.keyboard.press('Enter');

  // ── Asserted success: the full cross-gateway HANDSHAKE completed (discovery →
  // friend request → accept → cert exchange → DM thread open on BOTH sides). This
  // is the federation coverage test_relay_e2e doesn't have (it drives the protocol
  // directly). If we got here, all of that worked.
  // Hard assertion: the cross-gateway, cert-based, E2E-encrypted DM must arrive,
  // decrypt, and render on Bob. This exercises the full path test_relay_e2e doesn't:
  // the UI handshake + browser-to-browser E2E key reconciliation across gateways.
  step = 'bob-receive-dm';
  await bob.waitForFunction(
    (t) => document.getElementById('message-feed')?.textContent.includes(t),
    { timeout: 15000 }, MSG).catch(async () => {
      const feed = await bob.evaluate(() => document.getElementById('message-feed')?.textContent || '');
      fail(/could not decrypt|decryption error/i.test(feed)
        ? `cross-gateway DM "${MSG}" arrived but failed to DECRYPT (E2E key reconciliation)`
        : `cross-gateway DM "${MSG}" did not arrive/render on Bob`);
    });

  if (process.exitCode) throw new Error('stop');
  await bob.waitForFunction(() => window.__historyFailures > 0, { timeout: 5000 }).catch(() => {});

  // ── THE ROUND'S ASSERTION: reload Bob and reopen the DM. The message is E2E —
  // the server only holds ciphertext the forward ratchet can't re-decrypt — so
  // without the local plaintext cache (dmhistory.js) it would come back as
  // "[could not decrypt]". It must render as readable plaintext.
  const recoveryBefore = await bob.evaluate(async text => {
    const { pendingDmReceives } = await import('./e2e.js');
    return { failures: window.__historyFailures,
      pending: (await pendingDmReceives()).filter(row => row.content === text).length };
  }, MSG);
  if (!recoveryBefore.failures || recoveryBefore.pending !== 1) {
    throw Error('gateway receive did not retain encrypted recovery: ' + JSON.stringify(recoveryBefore));
  }

  step = 'reload-bob';
  await bob.reload({ waitUntil: 'load', timeout: 20000 });
  await bob.evaluate(() => { const m = document.getElementById('onboarding-modal'); if (m) m.style.display = 'none'; });
  await bob.waitForFunction(() => document.querySelector('.dot')?.classList.contains('online'), { timeout: 15000 })
    .catch(() => fail('Bob did not reconnect after reload'));
  if (process.exitCode) throw new Error('stop');

  step = 'bob-reopen-dm';
  await bob.waitForFunction(() => document.querySelector('#dm-list li.dm-item'), { timeout: 15000 })
    .catch(() => fail('DM/contact gone from Bob after reload'));
  if (process.exitCode) throw new Error('stop');
  await sleep(500);
  await bob.evaluate(() => (document.querySelector('#dm-list li.dm-item')).click());
  await bob.waitForFunction(() => {
    const h = document.getElementById('chat-header-name'); return h && !/welcome/i.test(h.textContent || '');
  }, { timeout: 8000 }).catch(() => fail('Bob could not reopen the DM after reload'));
  if (process.exitCode) throw new Error('stop');
  await sleep(1500); // let server history + local plaintext merge settle

  const pendingAfter = await bob.evaluate(async text => {
    const { pendingDmReceives } = await import('./e2e.js');
    return (await pendingDmReceives()).filter(row => row.content === text).length;
  }, MSG);
  if (pendingAfter) throw Error('gateway recovery was not cleaned after reload');
  console.log('  ✓ interrupted gateway history write recovers from encrypted state after reload');

  step = 'assert-plaintext-after-reload';
  const feedAfter = await bob.evaluate(() => document.getElementById('message-feed')?.textContent || '');
  if (!feedAfter.includes(MSG)) {
    // Diagnostics: what's in the local DM-history store + the reopened thread id?
    const diag = await bob.evaluate(async () => {
      const openIdb = () => new Promise((res) => {
        const r = indexedDB.open('proxion-dm-history');
        r.onsuccess = (e) => res(e.target.result);
        r.onerror = () => res(null);
      });
      const db = await openIdb();
      let rows = [];
      if (db && db.objectStoreNames.contains('messages')) {
        rows = await new Promise((res) => {
          const out = [];
          const tx = db.transaction('messages', 'readonly');
          const req = tx.objectStore('messages').openCursor();
          req.onsuccess = (e) => { const c = e.target.result; if (c) { out.push(c.value); c.continue(); } else res(out); };
          req.onerror = () => res(out);
        });
      }
      return {
        activeThread: (window.__activeThreadId || null),
        idbCount: rows.length,
        idb: rows.map(r => ({ id: (r.message_id || '').slice(0, 10), thread: (r.thread_id || '').slice(0, 18), content: (r.content || '').slice(0, 20) })),
      };
    });
    console.error(`  · idb dm-history records: ${diag.idbCount}`);
    console.error(`  · ${JSON.stringify(diag.idb)}`);
    console.error(`  · feed tail: "${feedAfter.slice(-120)}"`);
    fail(/could not decrypt|decryption error/i.test(feedAfter)
      ? `after reload the E2E DM shows "[could not decrypt]" — plaintext history NOT persisted`
      : `after reload the DM message "${MSG}" is missing from history`);
  }

  step = 'transcript-download';
  await historyTranscriptJourney(bob);

  // ── DM history OFF: a DM received while saving is off has no local copy, and
  // the gateway only holds its ciphertext. After a reload it must show the
  // "could not be decrypted" notice, never the raw envelope.
  const reopenBob = async (label) => {
    step = label + '-reload';
    await bob.reload({ waitUntil: 'load', timeout: 20000 });
    await bob.evaluate(() => { const m = document.getElementById('onboarding-modal'); if (m) m.style.display = 'none'; });
    await bob.waitForFunction(() => document.querySelector('.dot')?.classList.contains('online'), { timeout: 15000 })
      .catch(() => fail(`Bob did not reconnect (${label})`));
    if (process.exitCode) throw new Error('stop');
    await bob.waitForFunction(() => document.querySelector('#dm-list li.dm-item'), { timeout: 15000 })
      .catch(() => fail(`DM/contact gone from Bob (${label})`));
    if (process.exitCode) throw new Error('stop');
    await sleep(500);
    await bob.evaluate(() => (document.querySelector('#dm-list li.dm-item')).click());
    await bob.waitForFunction(() => {
      const h = document.getElementById('chat-header-name'); return h && !/welcome/i.test(h.textContent || '');
    }, { timeout: 8000 }).catch(() => fail(`Bob could not reopen the DM (${label})`));
    if (process.exitCode) throw new Error('stop');
    await sleep(1500);
  };
  step = 'history-off';
  await bob.evaluate(async () => { const s = window.proxionAppStorage || localStorage; s.setItem('dmHistoryEnabled', 'false'); await s.flush?.(); });
  await reopenBob('history-off');
  const MSG2 = 'dmoff-' + Math.random().toString(36).slice(2, 7);
  step = 'alice-send-dm-2';
  await alice.focus('#message-input');
  await alice.type('#message-input', MSG2);
  await alice.keyboard.press('Enter');
  await bob.waitForFunction((t) => document.getElementById('message-feed')?.textContent.includes(t),
    { timeout: 15000 }, MSG2).catch(() => fail(`second DM "${MSG2}" did not arrive on Bob`));
  if (process.exitCode) throw new Error('stop');
  await reopenBob('history-off-reopen');
  step = 'assert-no-ciphertext-history-off';
  const offView = await bob.evaluate(() => ({
    texts: [...document.querySelectorAll('#message-feed .msg-text')].map((e) => e.textContent || ''),
    notices: document.querySelectorAll('#message-feed .msg-undecryptable').length,
  }));
  const isCt = (s) => /^[A-Za-z0-9_-]{23,}$/.test(s.trim()) && /[a-z]/.test(s) && /[A-Z]/.test(s);
  const leaked = offView.texts.filter(isCt);
  if (leaked.length) fail(`history off: raw ciphertext rendered in the DM feed: "${leaked[0].slice(0, 40)}"`);
  else if (offView.texts.some((s) => s.includes(MSG2))) fail('history off: the unsaved DM came back as text (unexpected cache)');
  else if (!offView.notices) fail('history off: the unsaved DM shows neither text nor the undecryptable notice');
  if (process.exitCode) throw new Error('stop');

  // ── A network blip: Alice sends while her browser is offline but the socket
  // still reads open. The live echo dies with the socket; the catch-up history
  // after the reconnect must confirm the send instead of failing it.
  step = 'network-blip';
  const MSG3 = 'blip-' + Math.random().toString(36).slice(2, 7);
  await alice.setOfflineMode(true);
  await alice.focus('#message-input');
  await alice.type('#message-input', MSG3);
  await alice.keyboard.press('Enter');
  await sleep(5000);
  await alice.setOfflineMode(false);
  await bob.waitForFunction((t) => document.getElementById('message-feed')?.textContent.includes(t),
    { timeout: 30000 }, MSG3).catch(() => fail(`the DM sent during a blip ("${MSG3}") did not arrive on Bob`));
  await sleep(20000);   // past the 18s confirm timeout
  const blip = await alice.evaluate((t) => {
    const el = [...document.querySelectorAll('#message-feed .message')].find((e) => (e.textContent || '').includes(t));
    return el ? { failed: el.classList.contains('msg-failed'), pending: el.classList.contains('msg-pending') } : null;
  }, MSG3);
  if (!blip) fail('the DM sent during a blip is missing from Alice\'s feed');
  else if (blip.failed || blip.pending) fail(`a delivered DM sent during a blip shows ${blip.failed ? 'Not delivered' : 'pending'}`);
  if (process.exitCode) throw new Error('stop');

  step = 'durable-text-outbox';
  const reopen = async page => {
    await page.waitForFunction(() => document.querySelector('#dm-list li.dm-item'), { timeout: 20000 });
    await page.evaluate(() => document.querySelector('#dm-list li.dm-item').click());
  };
  await dmOutboxJourney({ sender: alice, receiver: bob, openSender: () => reopen(alice), openReceiver: () => reopen(bob), label: 'gateway text outbox' });

  // ── Post-quantum ratchet step across two gateways: both gateways advertise
  // pq_dm_fields, so each side advertises an X-Wing key and the next chain each
  // side starts takes the X-Wing step. Delivery proves the receiver mixed the
  // same secret: a missing or wrong step fails decryption.
  step = 'post-quantum-step';
  const exchange = async (from, to, text) => {
    await reopen(to); await reopen(from);
    await from.focus('#message-input'); await from.type('#message-input', text); await from.keyboard.press('Enter');
    // Interval polling: a background tab does not run animation frames.
    await to.waitForFunction((t) => document.getElementById('message-feed')?.textContent.includes(t), { timeout: 30000, polling: 500 }, text)
      .catch(() => fail(`post-quantum exchange: "${text}" did not arrive and decrypt`));
    if (process.exitCode) throw new Error('stop');
  };
  const tag = Math.random().toString(36).slice(2, 7);
  await exchange(bob, alice, 'pq-b1-' + tag);
  await exchange(alice, bob, 'pq-a1-' + tag);
  await exchange(bob, alice, 'pq-b2-' + tag);
  await exchange(alice, bob, 'pq-a2-' + tag);
  const pqState = (page) => page.evaluate(async () => {
    const e2e = await import('./e2e.js');
    const peers = Array.from({ length: (window.proxionAppStorage || localStorage).length }, (_, i) => (window.proxionAppStorage || localStorage).key(i)).filter((k) => k.includes('proxion_e2e_peer_pub_')).map((k) => k.split('proxion_e2e_peer_pub_')[1]);
    const out = [];
    for (const peer of peers) {
      const st = await e2e.loadRatchetState(peer);
      if (st) out.push({ safe: await e2e.ratchetSessionQuantumSafe(peer), sent: !!st.pqPeerUsed, received: !!st.pqSelfPrev, kem: !!st.pqCt });
    }
    return out;
  });
  const [aPq, bPq] = [await pqState(alice), await pqState(bob)];
  const stepped = (rows) => rows.some((r) => r.safe && r.sent && r.received && !r.kem);
  if (!stepped(aPq) || !stepped(bPq)) fail(`post-quantum: the gateway DM session did not take X-Wing steps both ways: ${JSON.stringify({ aPq, bPq })}`);
  else console.log('  ✓ cross-gateway DMs take the post-quantum ratchet step in both directions and still decrypt');
  if (process.exitCode) throw new Error('stop');

  step = 'done';
  if (pageErrors.length) fail(`uncaught page errors: ${pageErrors.join(' | ')}`);
  if (!process.exitCode) {
    console.log('  ✓ E2E DM history OK — cross-gateway E2E DM delivered + decrypted on Bob,');
    console.log(`    AND still readable plaintext "${MSG}" after Bob reloaded + reopened the DM,`);
    console.log('    AND with DM history off an unsaved DM reloads as the notice, not ciphertext.');
  }
} catch (e) {
  if (e.message !== 'stop' && e.message !== 'no bob addr') console.error(`  ✗ [${step}] threw: ${e.stack || e.message}`);
  if (!process.exitCode) process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  for (const p of procs) { try { p.kill(); } catch {} }
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
}
