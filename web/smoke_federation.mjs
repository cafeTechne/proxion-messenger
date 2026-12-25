// Two-gateway federation smoke (ROADMAP_2 H2) — the automated browser-level
// version of test_relay_e2e: two isolated gateways (Alice + Bob), two real
// browsers, driving the actual cross-gateway flow through the UI — add peer by
// Proxion address → friend request → accept → cross-gateway DM → assert it
// renders on the other side. Bob then joins a room hosted on Alice's gateway
// from its invite link, through his own gateway, and messages cross both ways.
//
//   node web/smoke_federation.mjs    (spawns both gateways; needs python + chrome)
//
// Exit 0 = the cross-gateway DM was delivered and rendered, non-zero = a step failed.

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { spawn } from 'child_process';
import { connect } from 'net';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import puppeteer from 'puppeteer-core';
import { SMOKE_APPLOCK_PASSPHRASE } from './scripts/smoke-applock-hook.mjs';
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
const MSG = 'fedmsg-' + Math.random().toString(36).slice(2, 7);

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
// Files under dir whose raw bytes contain text (SQLite pages, WAL, logs, pod cache).
function filesContaining(dir, text) {
  const hits = [];
  const needle = Buffer.from(text, 'utf8');
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const f = join(e.parentPath ?? e.path, e.name);
    try { if (readFileSync(f).includes(needle)) hits.push(f); } catch { /* locked or gone */ }
  }
  return hits;
}

const procs = [], dirs = [];
async function startGateway(name, previous = null) {
  const httpPort = previous?.httpPort || await freePort(), wsPort = previous?.wsPort || await freePort();
  const dataDir = previous?.dataDir || mkdtempSync(join(tmpdir(), `proxion-fed-${name}-`));
  if (!previous) dirs.push(dataDir);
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
  return { url: `http://127.0.0.1:${httpPort}/`, httpPort, wsPort, dataDir, process: p };
}

async function openClient(browser, url, label) {
  const page = await browser.newPage();
  page._console = [];
  page._pqWorkers = 0;
  // Live PQ Workers: a reload ends the old one.
  page.on('workercreated', w => { if (w.url().endsWith('/pq-worker.js')) page._pqWorkers++; });
  page.on('workerdestroyed', w => { if (w.url().endsWith('/pq-worker.js')) page._pqWorkers--; });
  page.on('console', m => page._console.push(`${m.type()}: ${m.text()}`));
  page.on('pageerror', e => { pageErrors.push(`${label}: ${e.message}`); page._console.push('PAGEERR: ' + e.message); console.error(`  [${label}] pageerror: ${e.message}`); });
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

  // Wrong input stays in the dialog with a reason: a typo (no gateway lookup) and
  // your own address (which used to arrive as a request from yourself).
  step = 'bob-add-bad-addresses';
  for (const [bad, want] of [['not an address', /valid invite link or address/i], [bobAddr, /your own address/i]]) {
    await bob.evaluate(() => document.getElementById('add-peer-btn').click());
    await bob.type('#add-peer-input', bad);
    await bob.evaluate(() => document.getElementById('add-peer-submit-btn').click());
    const got = await bob.waitForFunction((src) => {
      const e = document.getElementById('add-peer-error');
      return e && new RegExp(src, 'i').test(e.textContent) ? e.textContent : null;
    }, { timeout: 15000 }, want.source).then(h => h.jsonValue()).catch(() => null);
    const open = await bob.evaluate(() => getComputedStyle(document.getElementById('add-peer-modal')).display !== 'none');
    if (!got || !open) fail(`adding "${bad.slice(0, 20)}" should keep the dialog open with an error (open=${open})`);
    await sleep(3500);   // past the "Found" note's 3s clear: the error must survive it
    if (!(await bob.evaluate((src) => new RegExp(src, 'i').test(document.getElementById('add-peer-error').textContent), want.source)))
      fail(`the error for "${bad.slice(0, 20)}" was cleared`);
    await bob.evaluate(() => { document.getElementById('add-peer-modal').style.display = 'none'; });
  }
  if (await bob.evaluate(() => !!document.querySelector('#friend-request-list li'))) fail('Bob got a friend request from himself');
  if (process.exitCode) throw new Error('stop');

  step = 'alice-add-peer';
  await alice.evaluate(() => document.getElementById('add-peer-btn').click());
  await alice.waitForFunction(() => {
    const m = document.getElementById('add-peer-modal'); return m && getComputedStyle(m).display !== 'none';
  }, { timeout: 5000 });
  // Use what "Copy short link" hands out: https://gw/i/<token>, no address in it.
  const bobShort = await bob.evaluate(() => window.proxionShortInviteUrl || '');
  if (!/\/i\/[0-9a-f]+$/.test(bobShort)) { fail(`Bob has no short invite link (got: ${bobShort})`); throw new Error('no short link'); }
  await alice.type('#add-peer-input', bobShort);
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
  // Acceptance must stay pending while the requester is offline. Reopening
  // Bob restores the durable intent, and Retry confirms it after Alice returns.
  const stopped = new Promise(resolve => A.process.once('exit', resolve));
  A.process.kill(); await stopped;
  await bob.evaluate(() => document.querySelector('#friend-request-list li [data-fr-action="accept"]').click());
  await bob.waitForFunction(() => document.querySelector('#friend-request-list [data-fr-acceptance]:not([hidden])')
    && document.querySelector('#friend-request-list [data-fr-action="accept"]')?.textContent === 'Retry', { timeout: 20000 });
  if (await bob.$('#dm-list li.dm-item')) throw Error('Offline acceptance falsely created a contact');
  await bob.reload({ waitUntil: 'networkidle2' });
  await bob.waitForFunction(() => document.querySelector('#friend-request-list [data-fr-acceptance]:not([hidden])')
    && !document.querySelector('#friend-request-list [data-fr-action="accept"]')?.disabled, { timeout: 20000 });
  if (await bob.$('#dm-list li.dm-item')) throw Error('Reload falsely completed an unconfirmed contact');
  Object.assign(A, await startGateway('alice', A));
  const retry = await bob.$('#friend-request-list [data-fr-action="accept"]');
  if (retry) await retry.click();
  console.log('  ✓ offline acceptance remains pending across reload; requester restart and Retry confirm it');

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
    { timeout: 20000, polling: 100 }).catch(() => fail('Bob never appeared as a contact/DM on Alice after acceptance'));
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

  // App Lock: locking ends Alice's PQ Worker and starts no other while locked;
  // unlocking loads her keys into exactly one fresh Worker, and DMs still go
  // both ways (her signature and PQ ratchet step, his decapsulation and hers).
  step = 'applock-pq-cycle';
  const waitWorkers = async (p, n, ms = 8000) => {
    const end = Date.now() + ms;
    while (p._pqWorkers !== n && Date.now() < end) await sleep(100);
    return p._pqWorkers === n;
  };
  if (await waitWorkers(alice, 1)) {
    await alice.evaluate(() => document.getElementById('applock-lock-now-btn').click());
    await alice.waitForFunction(() => document.getElementById('app-lock-screen')?.style.display === 'flex', { timeout: 5000 })
      .catch(() => fail('Lock now did not show the lock screen'));
    if (!await waitWorkers(alice, 0)) fail(`after lock ${alice._pqWorkers} PQ Workers are still live`);
    await sleep(1000);
    if (alice._pqWorkers !== 0) fail(`a PQ Worker started while locked (${alice._pqWorkers} live)`);
    // The unlock waits for a paint, which a background tab never does.
    await alice.bringToFront();
    await alice.type('#app-lock-passphrase', SMOKE_APPLOCK_PASSPHRASE);
    await alice.keyboard.press('Enter');
    await alice.waitForFunction(() => document.getElementById('app-lock-screen')?.style.display === 'none', { timeout: 15000 })
      .catch(() => fail('the lock screen stayed up after the passphrase'));
    if (!await waitWorkers(alice, 1)) fail(`after unlock ${alice._pqWorkers} PQ Workers are live, not 1`);
    const MSG2 = 'after-unlock-' + Math.random().toString(36).slice(2, 7);
    await alice.focus('#message-input');
    await alice.type('#message-input', MSG2);
    await alice.keyboard.press('Enter');
    // Each side renders in the foreground tab, as when the DM was first sent.
    await bob.bringToFront();
    await bob.waitForFunction((t) => document.getElementById('message-feed')?.textContent.includes(t), { timeout: 15000 }, MSG2)
      .catch(() => fail(`Alice's DM "${MSG2}" after lock and unlock did not reach Bob`));
    const MSG3 = 'reply-after-unlock-' + Math.random().toString(36).slice(2, 7);
    await bob.focus('#message-input');
    await bob.type('#message-input', MSG3);
    await bob.keyboard.press('Enter');
    await alice.bringToFront();
    await alice.waitForFunction((t) => document.getElementById('message-feed')?.textContent.includes(t), { timeout: 15000 }, MSG3)
      .catch(() => fail(`Bob's reply "${MSG3}" did not open on Alice after her unlock`));
    if (/could not decrypt|not opened/i.test(await bob.evaluate(() => document.getElementById('message-feed')?.textContent || ''))) {
      fail('Bob shows an undecryptable or unverified message after Alice unlocked');
    }
    if (alice._pqWorkers !== 1) fail(`${alice._pqWorkers} PQ Workers live on Alice after the DMs`);
    await bob.bringToFront();   // as before this step: the rest drives Bob
    if (!process.exitCode) console.log('  ✓ App Lock ends the PQ Worker; after unlock one fresh Worker signs, steps and opens DMs');
  } else {
    fail(`Alice has ${alice._pqWorkers} PQ Workers before the lock`);
  }
  if (process.exitCode) throw new Error('stop');

  // Bob accepts a room invite link from Alice's gateway. He joins through his
  // OWN gateway: the tab stays on B, the room lands in B's sidebar, and
  // messages cross in both directions.
  step = 'room-invite-across-gateways';
  {
    const ROOM = 'fedroom-' + Math.random().toString(36).slice(2, 6);
    await alice.evaluate(() => document.getElementById('create-room-btn').click());
    await alice.waitForSelector('#room-name-input', { visible: true, timeout: 5000 });
    await alice.type('#room-name-input', ROOM);
    await alice.evaluate(() => document.getElementById('room-create-submit').click());
    await alice.waitForFunction(() => (document.getElementById('room-invite-url')?.textContent || '').includes('?join='),
      { timeout: 10000, polling: 250 }).catch(async (e) => {
      const st = await alice.evaluate(() => ({
        url: document.getElementById('room-invite-url')?.textContent,
        err: document.getElementById('room-create-error')?.textContent,
        result: document.getElementById('room-invite-result')?.style.display,
      }));
      console.error('  · room create state:', JSON.stringify(st), '\n' + alice._console.slice(-8).join('\n'));
      throw e;
    });
    const link = await alice.evaluate(() => document.getElementById('room-invite-url').textContent.trim());
    await alice.evaluate(() => document.getElementById('room-create-done-btn').click());
    if (new URL(link).origin !== new URL(A.url).origin) fail(`invite link is not on Alice's gateway: ${link}`);
    await bob.evaluate(() => document.getElementById('join-room-btn').click());
    await bob.waitForSelector('#join-room-input', { visible: true, timeout: 5000 });
    await bob.type('#join-room-input', link);
    await bob.evaluate(() => document.getElementById('join-room-submit-btn').click());
    const inRoomList = (p) => p.waitForFunction((n) => [...document.querySelectorAll('#room-list li')]
      .some((l) => l.textContent.includes(n)), { timeout: 15000, polling: 250 }, ROOM).then(() => true, () => false);
    if (!(await inRoomList(bob))) {
      const err = await bob.evaluate(() => document.getElementById('join-room-error')?.textContent || '').catch(() => '(page gone)');
      fail(`Alice's room never appeared on Bob's gateway (join error: "${err}")`);
    }
    if (new URL(bob.url()).origin !== new URL(B.url).origin) fail(`Bob's tab left his gateway for ${bob.url()}`);
    if (process.exitCode) throw new Error('stop');
    const openRoom = (p) => p.evaluate((n) => {
      const li = [...document.querySelectorAll('#room-list li')].find((l) => l.textContent.includes(n));
      (li.querySelector('[data-room-id]') || li.querySelector('button,a') || li).click();
    }, ROOM);
    const sendText = async (p, text) => {
      await p.focus('#message-input');
      await p.type('#message-input', text);
      await p.keyboard.press('Enter');
    };
    const feedHas = (p, text) => p.waitForFunction((x) => document.getElementById('message-feed')?.textContent.includes(x),
      { timeout: 15000, polling: 250 }, text).then(() => true, () => false);
    await openRoom(alice); await openRoom(bob); await sleep(800);
    const fromAlice = 'room-a-' + Math.random().toString(36).slice(2, 6);
    await sendText(alice, fromAlice);
    if (!(await feedHas(bob, fromAlice))) fail("Alice's room message never reached Bob's gateway");
    const fromBob = 'room-b-' + Math.random().toString(36).slice(2, 6);
    await sendText(bob, fromBob);
    if (!(await feedHas(alice, fromBob))) fail("Bob's room message never reached Alice's gateway");
    if (process.exitCode) throw new Error('stop');

    // Neither the E2E DM's plaintext nor the encrypted room's messages may reach
    // either gateway: not its database, not anything else in its data dir, not
    // its log (which would show a relay payload). The room's name is plain
    // metadata, so finding it proves the scan reads the files they would be in.
    step = 'plaintext-not-on-gateways';
    await sleep(1500);
    if (!filesContaining(dirs[0], ROOM).length) fail("scan control: the room name not found in Alice's gateway's data dir");
    for (const [i, dir] of dirs.entries()) {
      if (!filesContaining(dir, '[proxion-room-e2e:v1]').length) fail(`gateway ${i} holds no sealed room messages`);
    }
    if (!process.exitCode) console.log('  ✓ the room crossed gateways sealed: neither gateway holds its text');
    for (const [i, dir] of dirs.entries()) {
      for (const [label, text] of [['E2E DM', MSG], ['room message', fromAlice], ['room reply', fromBob]]) {
        const hits = filesContaining(dir, text);
        if (hits.length) fail(`${label} plaintext found on gateway ${i}: ${hits.join(', ')}`);
        if (procs[i]._log().includes(text)) fail(`${label} plaintext found in gateway ${i}'s log`);
      }
    }
    if (process.exitCode) throw new Error('stop');
    step = 'room-invite-across-gateways';
    // Back to the DM for the profile-card steps below.
    await bob.evaluate(() => (document.querySelector('#dm-list li.dm-item')).click());
    if (!(await feedHas(bob, MSG))) fail('Bob could not reopen the DM with Alice after the room steps');
    if (process.exitCode) throw new Error('stop');
  }

  // The profile card's Send DM opens the friend's existing chat, not a second
  // thread keyed by their id.
  step = 'bob-profile-send-dm';
  const openAliceCard = async () => {
    const av = await bob.$('#message-feed [data-msg-action="profile"][data-webid]');
    if (!av) throw new Error("no avatar on Alice's message");
    await av.click();
    await bob.waitForFunction(() => getComputedStyle(document.getElementById('profile-card')).display !== 'none',
      { timeout: 5000 });
  };
  const header = await bob.evaluate(() => document.getElementById('chat-header-name').textContent);
  await openAliceCard();
  await bob.evaluate(() => document.getElementById('profile-dm-btn').click());
  await sleep(800);
  if (await bob.evaluate(() => !!document.querySelector('[id^="nav-local-"]'))) {
    fail("Send DM on the profile card opened a second chat instead of the friend's thread");
  }
  if ((await bob.evaluate(() => document.getElementById('chat-header-name').textContent)) !== header) {
    fail("Send DM on the profile card left the friend's chat");
  }

  // Blocking stops Bob's own messages to Alice across gateways.
  step = 'bob-blocks-alice';
  await openAliceCard();
  await bob.evaluate(() => document.getElementById('profile-block-btn').click());
  await sleep(800);
  const BLOCKED_MSG = 'after-block-' + Math.random().toString(36).slice(2, 7);
  await bob.focus('#message-input');
  await bob.type('#message-input', BLOCKED_MSG);
  await bob.keyboard.press('Enter');
  if (!(await bob.waitForFunction(() => /blocked this person/i.test(document.body.textContent), { timeout: 5000 })
    .then(() => true, () => false))) fail('Bob was not told the message was not sent because of the block');
  await sleep(2500);
  if (await alice.evaluate((m) => document.body.textContent.includes(m), BLOCKED_MSG)) {
    fail('a message Bob sent after blocking Alice still reached her');
  }

  // The DM's ML-DSA signatures and KEM steps ran in one long-lived wasm Worker
  // per page, under the gateway's CSP, without falling back to noble.
  step = 'pq-wasm';
  const startedByApp = [alice, bob].every(p => p._pqWorkers === 1);
  for (const [name, p] of [['Alice', alice], ['Bob', bob]]) {
    const backend = await p.evaluate(async () => (await import('/pq-wasm.js')).pqBackend());
    const fallback = p._console.find(l => l.includes('PQ wasm unavailable'));
    if (backend !== 'wasm' || p._pqWorkers !== 1 || fallback) {
      fail(`${name}: PQ backend ${backend}, ${p._pqWorkers} live PQ Workers${fallback ? ', ' + fallback : ''}`);
    }
  }
  if (!process.exitCode) console.log(`  · PQ operations ran in one wasm Worker per page${startedByApp ? ', started by the app' : ''}`);

  step = 'done';
  if (pageErrors.length) fail(`uncaught page errors: ${pageErrors.join(' | ')}`);
  if (!process.exitCode) {
    console.log('  ✓ federation OK — discover → friend request → accept → cert exchange → DM thread on both sides,');
    console.log(`    AND cross-gateway E2E DM "${MSG}" delivered, decrypted, and rendered on Bob.`);
  }
} catch (e) {
  if (e.message !== 'stop' && e.message !== 'no bob addr') console.error(`  ✗ [${step}] threw: ${e.message}`);
  if (!process.exitCode) process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  for (const p of procs) { try { p.kill(); } catch {} }
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
}
