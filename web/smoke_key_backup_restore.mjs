// Key backup restore in the browser build, against a live CSS pod. Alice talks
// to Bob in a DM and in an encrypted room, both verify each other, and Alice
// saves a key backup (with contacts and verification marks) to her pod. In a
// new browser profile she signs in, is offered the pod copy next to Start
// fresh, restores it with her code, and:
//   - her public keys are the ones Bob knows, and x25519-pub.json has epoch 1
//   - her verification mark for Bob is back
//   - the encrypted room's history opens again
//   - the DM continues in both directions: Bob sees no key change and keeps
//     his verification mark, and takes her new session (higher key epoch)
//   - the old profile, still open, shows "Keys were restored on another
//     device" and does not write x25519-pub.json or signer.json again, also
//     after a reload
// Then the restored browser replaces its keys ("Replace my keys"):
//   - new keys are published at epoch 2, the old pod copy is deleted on request
//   - the old profile now shows "Your keys were replaced on another device" and
//     stays silent, also after a reload
//   - the encrypted room's history still opens
//   - Bob, a member of the room, still sees the room message Alice deleted
//     before the replace as deleted, her reaction from before, and her message
//     as verified: her entries were signed again with the new signer
//   - Bob writes first: a DM he sends within ten minutes of his last read of
//     her key document goes to the old session and shows as "could not
//     decrypt" in the new browser; his next DM after that reads her keys again,
//     sees a key change (verification cleared), starts a new post-quantum
//     session, and the DM continues on the new keys in both directions
//
//   node web/smoke_key_backup_restore.mjs
// Needs Chrome (or PROXION_CHROME), openssl, and npx (for CSS). Self-skips if
// the cert or CSS cannot be produced.

import { existsSync } from 'fs';
import { resolve, join } from 'path';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';
import { startCss, provisionAccount } from './scripts/css-harness.mjs';
import { buildAndServeHttps, signIn, settleName, consentClick } from './scripts/e2e-signin.mjs';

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
const tag = () => Math.random().toString(36).slice(2, 8);

let browser = null, served = null, css = null;
async function cleanup() {
  try { if (browser) await browser.close(); } catch { /**/ }
  try { if (served) served.server.close(); } catch { /**/ }
  try { if (css) css.stop(); } catch { /**/ }
}

const waitFor = (page, fn, arg, ms = 20000) => page.waitForFunction(fn, { timeout: ms, polling: 500 }, arg).then(() => true, () => false);
const feedHas = (text) => (document.getElementById('message-feed')?.innerText || '').includes(text);
async function drainUntil(page, check, arg, tries = 15) {
  for (let i = 0; i < tries; i++) {
    try { await page.evaluate(() => window.proxionWebDm && Promise.all(Array.from({ length: 3 }, () => window.proxionWebDm.drainOnce()))); } catch { /**/ }
    if (await page.evaluate(check, arg).catch(() => false)) return true;
    await sleep(1200);
  }
  return false;
}
const openThread = (page, webid) => page.evaluate((w) => { document.getElementById('nav-' + w)?.querySelector('.dm-item-body')?.click(); }, webid);
async function addPeer(page, webid) {
  await page.evaluate(() => document.getElementById('add-peer-btn').click());
  await page.waitForSelector('#add-peer-input', { visible: true, timeout: 10000 });
  await page.type('#add-peer-input', webid);
  await page.click('#add-peer-submit-btn');
  await page.waitForFunction((w) => !!document.getElementById('nav-' + w), { timeout: 15000 }, webid);
}
async function sendDm(page, text) {
  await page.focus('#message-input');
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
  await sleep(600);
  const prompted = await page.evaluate(() => { const m = document.getElementById('confirm-modal'); return !!m && getComputedStyle(m).display !== 'none'; });
  if (prompted) throw Error('the DM was about to go out unencrypted');
  return page.waitForFunction((t) => Array.from(document.querySelectorAll('#message-feed [id^="msg-"]'))
    .some((el) => el.innerText.includes(t) && !el.classList.contains('msg-pending')), { timeout: 20000 }, text)
    .then(() => true).catch(() => false);
}
// The app's own e2e.js module instance (the web build serves modules unbundled).
const verify = (page, peer) => page.evaluate(async (p) => { const m = await import('./e2e.js'); return m.markPeerVerified(p) && m.isPeerVerified(p); }, peer);
const isVerified = (page, peer) => page.evaluate(async (p) => (await import('./e2e.js')).isPeerVerified(p), peer);
const keysOf = (page) => page.evaluate(async () => {
  const m = await import('./e2e.js');
  await m.initE2E();
  return { pub: m.myX25519PubB64u(), xwing: m.myXwingPubB64u(), epoch: m.keyEpoch() };
});
const podJson = (page, url) => page.evaluate(async (u) => {
  const res = await (await import('./auth.js')).solidSession.fetch(u, { cache: 'no-store' });
  return res.ok ? res.json() : null;
}, url);
const podEtag = (page, url) => page.evaluate(async (u) => {
  const res = await (await import('./auth.js')).solidSession.fetch(u, { method: 'HEAD', cache: 'no-store' });
  return res.ok ? res.headers.get('etag') || res.headers.get('last-modified') : null;
}, url);
const cloneBanner = () => {
  const el = document.getElementById('key-clone-banner');
  return { shown: !!el && getComputedStyle(el).display !== 'none', text: el?.innerText || '' };
};
const refreshRoom = (page, id) => page.evaluate((rid) => window.proxionWebRooms?.refresh(rid), id).catch(() => {});
const seesRoomText = (txt) => Array.from(document.querySelectorAll('#message-feed .message')).some((el) => (el.textContent || '').includes(txt));
const promptOpen = () => { const m = document.getElementById('confirm-modal'); return !!m && getComputedStyle(m).display !== 'none'; };
// What a room member computes from the day file: proofs checked against the
// signers published now (read without the cache), deletes, edits and reactions applied.
const memberRoomView = (page, a) => page.evaluate(async ({ dayUrl, owner, del, kept }) => {
  const [lc, rc, pod, auth, webdm] = await Promise.all([import('./longchat.js'), import('./room-changes.js'),
    import('./pod.js'), import('./auth.js'), import('./webdm.js')]);
  const res = await auth.solidSession.fetch(dayUrl, { headers: { Accept: 'application/ld+json' }, cache: 'no-store' });
  if (!res.ok) return { status: res.status };
  const json = await res.json();
  const trust = { fetchPeerSigner: (root) => pod.podFetchPeerSigner(root, { fresh: true }), peerPodRoot: webdm.peerPodRootFromWebId, ownerWebId: owner };
  const messages = await lc.verifyLongChatMessages(lc.parseLongChatJsonLd(json), trust);
  await rc.applyMessageChanges(messages, json, trust);
  const d = messages.find((m) => m.message_id === del), k = messages.find((m) => m.message_id === kept);
  return { found: !!d && !!k, deleted: !!d?.deleted, deletedVerified: !!d?.sender_verified,
    reacted: (k?.reactions?.['\u{1F44D}'] || []).includes(owner), verified: !!k?.sender_verified,
    resigned: JSON.stringify(json).includes(lc.P.resignProof) };
}, a);

try {
  step = 'serve';
  served = await buildAndServeHttps(HERE, join(HERE, 'scripts', 'build-web.mjs'), { keepLocalPodCsp: true });
  if (!served) { await cleanup(); skipSmoke('could not build/serve over https (openssl?).'); }
  ok('built + serving the web app over https');

  step = 'css';
  css = await startCss({ allowSelfSignedClientId: true }).catch(() => null);
  if (!css) { await cleanup(); skipSmoke('no CSS pod available (offline / npx blocked).'); }
  const stamp = Date.now();
  const alice = await provisionAccount(css.url, { email: `alice-${stamp}@test.example`, password: 'pw-12345678', label: 'alice' });
  const bob = await provisionAccount(css.url, { email: `bob-${stamp}@test.example`, password: 'pw-12345678', label: 'bob' });
  ok('CSS pod up + two accounts provisioned');

  browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox', '--disable-gpu', '--ignore-certificate-errors'] });
  const ctxA = await browser.createBrowserContext();
  const pageA = await ctxA.newPage();
  const pageP = await (await browser.createBrowserContext()).newPage();
  const errs = [], bobWarnings = [];
  pageA.on('pageerror', (e) => errs.push('A: ' + e.message));
  pageP.on('pageerror', (e) => errs.push('Bob: ' + e.message));
  pageP.on('console', (m) => { if (m.text().includes('peer key changed')) bobWarnings.push(m.text()); });

  step = 'signin';
  await signIn(pageA, { appOrigin: served.origin, cssUrl: css.url, cookies: alice.cookies, name: 'Alice Restore' });
  await signIn(pageP, { appOrigin: served.origin, cssUrl: css.url, cookies: bob.cookies, name: 'Bob Restore' });
  await sleep(2500);   // inboxes and E2E keys published
  ok('Alice and Bob signed in');

  // ── An encrypted room with one message ──
  step = 'room';
  await pageA.evaluate(() => document.getElementById('create-room-btn').click());
  await pageA.waitForSelector('#room-name-input', { visible: true, timeout: 10000 });
  if (!await pageA.evaluate(() => document.getElementById('room-e2e-toggle').checked)) throw Error('room encryption is not on by default');
  await pageA.type('#room-name-input', 'restore-' + tag());
  await pageA.click('#room-create-submit');
  await pageA.waitForFunction(() => (document.getElementById('room-invite-url')?.textContent || '').includes('?join='), { timeout: 20000 });
  const invite = await pageA.$eval('#room-invite-url', (el) => el.textContent.trim());
  const roomId = decodeURIComponent(new URL(invite).searchParams.get('join').split('~')[0]);
  await pageA.click('#room-create-done-btn');
  await pageA.waitForFunction((rid) => !!document.getElementById('nav-' + rid), { timeout: 30000 }, roomId);
  await pageA.evaluate((rid) => document.getElementById('nav-' + rid).querySelector('.room-item-body').click(), roomId);
  await waitFor(pageA, () => !!document.getElementById('message-input') && !document.getElementById('message-input').disabled, null, 10000);
  const roomText = 'room-before-' + tag();
  await pageA.focus('#message-input'); await pageA.type('#message-input', roomText); await pageA.keyboard.press('Enter');
  if (!await waitFor(pageA, seesRoomText, roomText)) throw Error('the room message did not show');
  await sleep(2000);   // written to the pod in the background
  ok('Alice wrote a message in an encrypted room');
  // Bob joins it.
  await pageP.evaluate(() => document.getElementById('join-room-btn').click());
  await pageP.waitForSelector('#join-room-input', { visible: true, timeout: 10000 });
  await pageP.type('#join-room-input', invite);
  await pageP.click('#join-room-submit-btn');
  if (!await waitFor(pageA, promptOpen, null, 40000)) throw Error('the join prompt never appeared');
  await pageA.click('#confirm-ok');
  await waitFor(pageA, () => getComputedStyle(document.getElementById('confirm-modal')).display === 'none', null, 10000);
  if (!await waitFor(pageP, (rid) => !!document.getElementById('nav-' + rid), roomId, 40000)) throw Error('Bob never got the room');
  ok('Bob joined the room');

  // ── A DM in both directions, then both verify ──
  step = 'dm';
  await addPeer(pageA, bob.webId);
  await openThread(pageA, bob.webId);
  if (!await sendDm(pageA, 'dm-1')) throw Error('dm-1 was not delivered');
  if (!await drainUntil(pageP, (w) => !!document.getElementById('nav-' + w), alice.webId)) throw Error('dm-1 never reached Bob');
  await openThread(pageP, alice.webId);
  if (!await waitFor(pageP, feedHas, 'dm-1', 10000)) throw Error('Bob cannot read dm-1');
  if (!await sendDm(pageP, 'dm-2')) throw Error('dm-2 was not delivered');
  if (!await drainUntil(pageA, feedHas, 'dm-2')) throw Error('Alice never read dm-2');
  const markA = await verify(pageA, bob.webId);
  const markP = await verify(pageP, alice.webId);
  if (!markA || !markP) throw Error(`verification marks: alice=${markA} bob=${markP}`);
  const before = await keysOf(pageA);
  ok('Alice and Bob exchanged E2E DMs and verified each other');

  // ── Alice saves a key backup with contacts and verification marks ──
  step = 'backup';
  await pageA.evaluate(() => document.getElementById('settings-btn').click());
  await pageA.evaluate(() => document.getElementById('key-backup-create-btn').click());
  const code = await pageA.evaluate(() => document.getElementById('key-backup-code').textContent);
  await pageA.click('#key-backup-confirm');
  await pageA.click('#key-backup-peers');
  await pageA.click('#key-backup-save-btn');
  await pageA.waitForFunction(() => /pod/i.test(document.getElementById('key-backup-modal-status').textContent)
    && !document.getElementById('key-backup-modal-status').textContent.endsWith('…'), { timeout: 60000 });
  const saved = await pageA.evaluate(() => document.getElementById('key-backup-modal-status').textContent);
  if (saved !== 'Saved to your pod.') throw Error('backup save: ' + saved);
  ok('Alice saved a key backup with contacts and verification marks to her pod');

  // Regression (confirm above stacked key-backup modal): saving again hits a
  // pod-overwrite conflict and opens #confirm-modal from #key-backup-modal.
  // The confirm must paint at the viewport centre, take focus, and take Escape.
  step = 'backup-confirm-stack';
  await pageA.click('#key-backup-save-btn');
  if (!await waitFor(pageA, () => getComputedStyle(document.getElementById('confirm-modal')).display !== 'none', null, 30000)) {
    throw Error('pod overwrite confirm did not open from #key-backup-modal');
  }
  await waitFor(pageA, () => document.getElementById('confirm-modal')?.contains(document.activeElement), null, 5000);
  const stackCheck = await pageA.evaluate(() => {
    const confirm = document.getElementById('confirm-modal');
    const center = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
    return {
      centerInConfirm: !!(center && confirm && confirm.contains(center)),
      centerId: center?.id || center?.className || center?.tagName || null,
      focusedInConfirm: !!(confirm && confirm.contains(document.activeElement)),
      focusedId: document.activeElement?.id || null,
    };
  });
  if (!stackCheck.centerInConfirm || !stackCheck.focusedInConfirm) {
    throw Error('confirm from #key-backup-modal not on top or unfocused: ' + JSON.stringify(stackCheck));
  }
  await pageA.keyboard.press('Escape');
  const confirmClosed = await waitFor(pageA, () => getComputedStyle(document.getElementById('confirm-modal')).display === 'none', null, 5000);
  const backupStillOpen = await pageA.evaluate(() => getComputedStyle(document.getElementById('key-backup-modal')).display !== 'none');
  if (!confirmClosed || !backupStillOpen) {
    throw Error('Escape did not close confirm above #key-backup-modal: ' + JSON.stringify({ confirmClosed, backupStillOpen }));
  }
  await pageA.click('#key-backup-close-btn');
  await pageA.click('#settings-cancel-btn');
  ok('confirm opened from #key-backup-modal paints at centre, gets focus, and takes Escape');

  // ── A new browser profile signs in; the old one stays open ──
  step = 'new profile';
  if ((await pageA.evaluate(cloneBanner)).shown) throw Error('the restored-elsewhere notice shows before any restore');
  const pageB = await (await browser.createBrowserContext()).newPage();
  pageB.on('pageerror', (e) => errs.push('B: ' + e.message));
  const logB = [];
  pageB.on('console', (m) => { if (m.type() === 'warn' || m.type() === 'error') logB.push(m.text()); });
  const cssHost = new URL(css.url).hostname;
  for (const [name, value] of Object.entries(alice.cookies)) await pageB.setCookie({ name, value, domain: cssHost, path: '/' });
  await pageB.goto(served.origin + '?mode=web', { waitUntil: 'networkidle2', timeout: 30000 });
  await sleep(500);
  await pageB.evaluate((u) => { window.proxionWebLogin(u); }, css.url);
  await pageB.waitForSelector('input[name="webId"]', { timeout: 25000 });
  await pageB.click('input[name="webId"]');
  await consentClick(pageB, '#authorize');
  const offered = await waitFor(pageB, () => document.getElementById('key-restore-modal')?.style.display === 'flex', null, 30000);
  const offer = await pageB.evaluate(() => ({
    pod: !document.getElementById('key-restore-pod-btn').hidden,
    file: !document.getElementById('key-restore-file-btn').hidden,
    fresh: document.getElementById('key-restore-cancel-btn').textContent,
    engines: typeof window.proxionWebDm,
  }));
  if (offered && offer.pod && offer.file && offer.fresh === 'Start fresh' && offer.engines === 'undefined') {
    ok('a new browser is offered the pod key backup and a file next to Start fresh, before anything starts');
  } else throw Error('restore offer: ' + JSON.stringify({ offered, ...offer }));

  step = 'restore';
  await pageB.click('#key-restore-pod-btn');
  const label = await pageB.$eval('#key-restore-secret-label', (el) => el.textContent);
  await pageB.type('#key-restore-secret', 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG');
  await pageB.click('#key-restore-submit-btn');
  await pageB.waitForFunction(() => /does not open/.test(document.getElementById('key-restore-status').textContent), { timeout: 60000 });
  ok(`a wrong ${label.toLowerCase()} is refused with a plain message`);
  await pageB.$eval('#key-restore-secret', (el) => { el.value = ''; el.dispatchEvent(new Event('input')); });
  await pageB.type('#key-restore-secret', code.toLowerCase());
  await pageB.keyboard.press('Enter');
  if (!await waitFor(pageB, () => typeof window.proxionWebDm === 'object', null, 60000)) {
    const where = await pageB.evaluate(() => ({ modal: document.getElementById('key-restore-modal').style.display,
      status: document.getElementById('key-restore-status').textContent, confirm: getComputedStyle(document.getElementById('confirm-modal')).display }));
    throw Error('the app did not start after the restore: ' + JSON.stringify(where) + '\n    ' + logB.slice(-8).join('\n    '));
  }
  await settleName(pageB);
  const after = { ...await keysOf(pageB), verified: await isVerified(pageB, bob.webId) };
  await sleep(1500);   // x25519-pub.json is published after init
  const published = await podJson(pageB, alice.storageRoot + 'proxion/identity/x25519-pub.json');
  if (after.pub === before.pub && after.xwing === before.xwing && after.epoch === 1 && published?.pub === before.pub && published?.epoch === 1) {
    ok('the restored browser has the same public keys and publishes key epoch 1');
  } else fail('restored keys: ' + JSON.stringify({ before, after, published }));
  if (after.verified) ok('Alice\'s verification mark for Bob came back with the backup');
  else fail('Alice lost her verification mark for Bob');

  // ── The old profile learns that its keys were restored elsewhere ──
  step = 'old profile';
  const pubUrl = alice.storageRoot + 'proxion/identity/x25519-pub.json';
  const signerUrl = alice.storageRoot + 'proxion/identity/signer.json';
  await sleep(1500);   // signer.json is published after sign-in
  const tagsBefore = { pub: await podEtag(pageB, pubUrl), signer: await podEtag(pageB, signerUrl) };
  if (!tagsBefore.pub || !tagsBefore.signer) throw Error('no etag for the key documents: ' + JSON.stringify(tagsBefore));
  await pageA.evaluate(() => { window.dispatchEvent(new Event('focus')); });
  if (await waitFor(pageA, () => getComputedStyle(document.getElementById('key-clone-banner')).display !== 'none', null, 15000)) {
    const banner = await pageA.evaluate(cloneBanner);
    if (banner.text.includes('Keys were restored on another device.')) ok('the old profile shows "Keys were restored on another device" when it comes back to the foreground');
    else fail('notice text: ' + JSON.stringify(banner.text));
  } else fail('the old profile shows no notice after the restore');
  await pageA.reload({ waitUntil: 'networkidle2', timeout: 30000 });
  if (!await waitFor(pageA, () => typeof window.proxionWebDm === 'object', null, 30000)) throw Error('the old profile did not start after a reload');
  const shownAfterReload = await waitFor(pageA, () => getComputedStyle(document.getElementById('key-clone-banner')).display !== 'none', null, 15000);
  await sleep(4000);   // the reload's key publish and signer publish would have run by now
  const pubAfter = await podJson(pageB, pubUrl);
  const tagsAfter = { pub: await podEtag(pageB, pubUrl), signer: await podEtag(pageB, signerUrl) };
  if (shownAfterReload && pubAfter?.epoch === 1 && pubAfter?.pub === before.pub
      && tagsAfter.pub === tagsBefore.pub && tagsAfter.signer === tagsBefore.signer) {
    ok('after a reload the old profile still shows the notice and writes neither x25519-pub.json nor signer.json');
  } else fail('old profile after reload: ' + JSON.stringify({ shownAfterReload, pubAfter: pubAfter && { epoch: pubAfter.epoch, same: pubAfter.pub === before.pub }, tagsBefore, tagsAfter }));
  await pageA.evaluate(() => document.getElementById('key-clone-settings').click());
  const settingsOpen = await waitFor(pageA, () => document.getElementById('settings-modal')?.style.display === 'flex'
    && !document.getElementById('settings-key-backup').hidden, null, 10000);
  await pageA.evaluate(() => document.getElementById('settings-cancel-btn')?.click());
  await pageA.evaluate(() => document.getElementById('key-clone-dismiss').click());
  const dismissed = !(await pageA.evaluate(cloneBanner)).shown;
  if (settingsOpen && dismissed) ok('the notice opens Settings > Key backup and can be dismissed');
  else fail('notice actions: ' + JSON.stringify({ settingsOpen, dismissed }));

  step = 'room history';
  const listed = await waitFor(pageB, (rid) => !!document.getElementById('nav-' + rid), roomId, 40000);
  if (!listed) throw Error('the room is not in the restored sidebar');
  await pageB.evaluate((rid) => document.getElementById('nav-' + rid).querySelector('.room-item-body').click(), roomId);
  let history = false;
  for (let i = 0; i < 15 && !history; i++) { await refreshRoom(pageB, roomId); history = await waitFor(pageB, seesRoomText, roomText, 2000); }
  if (history) ok('the encrypted room\'s pod history opens with the restored keys');
  else fail('room history after restore: ' + JSON.stringify((await pageB.evaluate(() => document.getElementById('message-feed')?.innerText || '')).slice(0, 300)));

  step = 'dm after restore';
  if (!await waitFor(pageB, (w) => !!document.getElementById('nav-' + w), bob.webId, 15000)) await addPeer(pageB, bob.webId);
  await openThread(pageB, bob.webId);
  await waitFor(pageB, () => !!document.getElementById('message-input') && !document.getElementById('message-input').disabled, null, 10000);
  if (!await sendDm(pageB, 'dm-3')) throw Error('dm-3 was not delivered');
  if (await drainUntil(pageP, feedHas, 'dm-3')) ok('Bob reads Alice\'s first DM from the restored browser');
  else fail('Bob never read dm-3');
  const bobView = { verified: await isVerified(pageP, alice.webId),
    peerEpoch: await pageP.evaluate(async (p) => (await (await import('./e2e.js')).loadRatchetState(p))?.peerEpoch ?? null, alice.webId) };
  if (bobView.verified && !bobWarnings.length && bobView.peerEpoch === 1) ok('Bob sees no key change, keeps his verification mark, and took the session started at key epoch 1');
  else fail('Bob after the restore: ' + JSON.stringify({ ...bobView, bobWarnings }));
  if (!await sendDm(pageP, 'dm-4')) throw Error('dm-4 was not delivered');
  if (await drainUntil(pageB, feedHas, 'dm-4')) ok('Alice reads Bob\'s reply: both now share the new session');
  else fail('the restored browser never read dm-4');
  if (!await sendDm(pageB, 'dm-5') || !await drainUntil(pageP, feedHas, 'dm-5')) fail('the DM did not keep going after the reply');
  else ok('the DM keeps going in both directions');

  // ── Before the replace: Alice deletes a room message and reacts to another ──
  step = 'room entries';
  await pageB.evaluate((rid) => document.getElementById('nav-' + rid).querySelector('.room-item-body').click(), roomId);
  await waitFor(pageB, () => !!document.getElementById('message-input') && !document.getElementById('message-input').disabled, null, 10000);
  const deletedText = 'room-deleted-' + tag();
  await pageB.focus('#message-input'); await pageB.type('#message-input', deletedText); await pageB.keyboard.press('Enter');
  if (!await waitFor(pageB, seesRoomText, deletedText)) throw Error('the message to delete did not show');
  await sleep(2000);   // written to the pod in the background
  const entries = await pageB.evaluate(async ({ rid, gone, keep }) => {
    const [pod, lc, auth] = await Promise.all([import('./pod.js'), import('./longchat.js'), import('./auth.js')]);
    const container = lc.chatRootUrl(auth.podStorageRoot(), rid), owner = auth.solidSession.info.webId;
    const msgs = await pod.podReadChatRecentAt(container, 2, rid, owner);
    const d = msgs.find((m) => m.content === gone), k = msgs.find((m) => m.content === keep);
    if (!d || !k) return { found: msgs.map((m) => m.content) };
    const removed = await pod.podChangeMessageAt(container, d.message_id, d.timestamp, { kind: 'delete', expectedRevision: d.revision_id || '' }, owner);
    const reacted = await pod.podChangeMessageAt(container, k.message_id, k.timestamp, { kind: 'react', content: '\u{1F44D}' }, owner);
    return { dayUrl: lc.dayFileAt(container, d.timestamp), owner, del: d.message_id, kept: k.message_id, removed: removed.ok, reacted: reacted.ok,
      sameDay: lc.dayFileAt(container, d.timestamp) === lc.dayFileAt(container, k.timestamp) };
  }, { rid: roomId, gone: deletedText, keep: roomText });
  if (!entries.removed || !entries.reacted || !entries.sameDay) throw Error('room delete and reaction: ' + JSON.stringify(entries));
  const bobBefore = await memberRoomView(pageP, entries);
  if (bobBefore.found && bobBefore.deleted && bobBefore.reacted && bobBefore.verified) ok('Bob sees Alice\'s room message deleted, her reaction, and her message verified');
  else throw Error('Bob\'s room view before the replace: ' + JSON.stringify(bobBefore));

  // ── The restored browser replaces its keys ──
  step = 'replace';
  const backupUrl = alice.storageRoot + 'proxion/recovery/key-backup.json';
  const restored = { ...await keysOf(pageB), signer: (await podJson(pageB, signerUrl))?.signer };
  if (!await podJson(pageB, backupUrl)) throw Error('the pod copy is gone before the replace');
  await pageB.evaluate(() => document.getElementById('settings-btn').click());
  await pageB.evaluate(() => document.getElementById('key-replace-btn').click());
  if (!await waitFor(pageB, () => getComputedStyle(document.getElementById('confirm-modal')).display !== 'none', null, 10000)) throw Error('no confirmation before replacing keys');
  const asked = await pageB.evaluate(() => ({ title: document.getElementById('confirm-title').textContent,
    body: document.getElementById('confirm-msg').textContent, okDisabled: document.getElementById('confirm-ok').disabled,
    check: !document.getElementById('confirm-check-row').hidden }));
  if (asked.title === 'Replace your keys?' && asked.okDisabled && asked.check && /key change/.test(asked.body) && /cannot be read/.test(asked.body)) {
    ok('Replace my keys asks first, explains the key change, and needs the check ticked');
  } else throw Error('replace confirmation: ' + JSON.stringify(asked));
  await pageB.click('#confirm-check');
  await Promise.all([pageB.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }), pageB.click('#confirm-ok')]);
  if (!await waitFor(pageB, () => typeof window.proxionWebDm === 'object', null, 60000)) throw Error('the app did not start after replacing keys');
  const answerConfirm = async (title, ok) => {
    const seen = await waitFor(pageB, (t) => getComputedStyle(document.getElementById('confirm-modal')).display !== 'none'
      && document.getElementById('confirm-title').textContent === t, title, 30000);
    if (!seen) return false;
    await pageB.click(ok ? '#confirm-ok' : '#confirm-cancel');
    await sleep(500);
    return true;
  };
  const offeredDelete = await answerConfirm('Delete the old key backup?', true);
  const offeredBackup = await answerConfirm('Back up your new keys?', false);
  await sleep(1500);
  const replaced = { ...await keysOf(pageB) };
  let pubDoc = null, signerDoc = null;
  for (let i = 0; i < 20; i++) {
    pubDoc = await podJson(pageB, pubUrl); signerDoc = await podJson(pageB, signerUrl);
    if (pubDoc?.pub === replaced.pub && signerDoc?.signer && signerDoc.signer !== restored.signer) break;
    await sleep(500);
  }
  if (replaced.pub !== restored.pub && replaced.xwing !== restored.xwing && replaced.epoch === 2
      && pubDoc?.pub === replaced.pub && pubDoc?.xwing_pub === replaced.xwing && pubDoc?.epoch === 2 && signerDoc?.signer !== restored.signer) {
    ok('new keys are in use and published at key epoch 2, with a new signer');
  } else fail('after replace: ' + JSON.stringify({ restored: { epoch: restored.epoch }, replaced: { epoch: replaced.epoch, same: replaced.pub === restored.pub },
    published: pubDoc && { epoch: pubDoc.epoch, ours: pubDoc.pub === replaced.pub }, signerChanged: signerDoc?.signer !== restored.signer }));
  if (offeredDelete && offeredBackup && !await podJson(pageB, backupUrl)) ok('after the reload it offers to delete the old pod copy (deleted) and to back up the new keys');
  else fail('offers after replace: ' + JSON.stringify({ offeredDelete, offeredBackup }));

  step = 'old profile after replace';
  const tagsReplaced = { pub: await podEtag(pageB, pubUrl), signer: await podEtag(pageB, signerUrl) };
  await pageA.evaluate(() => { window.dispatchEvent(new Event('focus')); });
  const replacedShown = await waitFor(pageA, () => getComputedStyle(document.getElementById('key-clone-banner')).display !== 'none'
    && document.getElementById('key-clone-banner').innerText.includes('Your keys were replaced on another device.'), null, 40000);
  await pageA.reload({ waitUntil: 'networkidle2', timeout: 30000 });
  if (!await waitFor(pageA, () => typeof window.proxionWebDm === 'object', null, 30000)) throw Error('the old profile did not start after a reload');
  const replacedAfterReload = await waitFor(pageA, () => getComputedStyle(document.getElementById('key-clone-banner')).display !== 'none', null, 15000);
  const oldStatus = await pageA.evaluate(async () => (await import('./e2e.js')).keyEpochStatus());
  await sleep(4000);
  const tagsLater = { pub: await podEtag(pageB, pubUrl), signer: await podEtag(pageB, signerUrl) };
  if (replacedShown && replacedAfterReload && oldStatus.ahead && oldStatus.replaced
      && tagsLater.pub === tagsReplaced.pub && tagsLater.signer === tagsReplaced.signer) {
    ok('the old profile shows "Your keys were replaced on another device" and writes neither key document, also after a reload');
  } else fail('old profile after replace: ' + JSON.stringify({ replacedShown, replacedAfterReload, oldStatus, tagsReplaced, tagsLater }));

  step = 'room after replace';
  if (!await waitFor(pageB, (rid) => !!document.getElementById('nav-' + rid), roomId, 40000)) throw Error('the room is not in the sidebar after the replace');
  await pageB.evaluate((rid) => document.getElementById('nav-' + rid).querySelector('.room-item-body').click(), roomId);
  let roomAfter = false;
  for (let i = 0; i < 15 && !roomAfter; i++) { await refreshRoom(pageB, roomId); roomAfter = await waitFor(pageB, seesRoomText, roomText, 2000); }
  if (roomAfter) ok('the encrypted room\'s history still opens after the keys were replaced');
  else fail('room history after replace');
  let bobAfterReplace = null;
  for (let i = 0; i < 10; i++) {
    bobAfterReplace = await memberRoomView(pageP, entries);
    if (bobAfterReplace.deleted && bobAfterReplace.reacted && bobAfterReplace.verified) break;
    await sleep(1000);
  }
  if (bobAfterReplace.found && bobAfterReplace.deleted && bobAfterReplace.reacted && bobAfterReplace.verified && bobAfterReplace.resigned) {
    ok('after the replace Bob still sees the deleted room message as deleted, Alice\'s reaction, and her message verified (signed again)');
  } else fail('Bob\'s room view after the replace: ' + JSON.stringify(bobAfterReplace));

  step = 'dm after replace';
  // Bob writes first, before he has read Alice's new keys.
  if (!await isVerified(pageP, alice.webId)) throw Error('Bob lost his verification mark before the replace reached him');
  const e2eOf = (page, fn, arg) => page.evaluate(async ([f, a]) => { const m = await import('./e2e.js'); return m[f](a); }, [fn, arg]);
  if (await e2eOf(pageP, 'cachedPeerPub', alice.webId) !== restored.pub) throw Error('Bob read Alice\'s new keys before writing');
  const warningsBefore = bobWarnings.length;
  if (!await waitFor(pageB, (w) => !!document.getElementById('nav-' + w), bob.webId, 15000)) await addPeer(pageB, bob.webId);
  await openThread(pageB, bob.webId);
  await openThread(pageP, alice.webId);
  await waitFor(pageP, () => !!document.getElementById('message-input') && !document.getElementById('message-input').disabled, null, 10000);
  // Within ten minutes of his last read of her key document, Bob's DM goes to the
  // old session. Alice cannot read it and says so in the thread, once.
  if (!await sendDm(pageP, 'dm-6')) throw Error('dm-6 was not delivered');
  const undecryptable = 'Could not decrypt this message on this device.';
  if (await drainUntil(pageB, feedHas, undecryptable)) ok('a DM Bob wrote to the old session shows as "could not decrypt" with the new keys, not as nothing');
  else fail('the browser with new keys showed nothing for dm-6: ' + JSON.stringify((await pageB.evaluate(() => document.getElementById('message-feed')?.innerText || '')).slice(-300)));
  // Ten minutes on (or after a failed delivery) Bob reads her key document again
  // before his next DM: a key change, and a new post-quantum session.
  await e2eOf(pageP, 'markPeerKeyStale', alice.webId);
  if (!await sendDm(pageP, 'dm-7')) throw Error('dm-7 was not delivered');
  const bobAfter = { verified: await isVerified(pageP, alice.webId), warned: bobWarnings.length > warningsBefore,
    cached: await e2eOf(pageP, 'cachedPeerPub', alice.webId),
    session: await pageP.evaluate(async (p) => { const s = await (await import('./e2e.js')).loadRatchetState(p); return s && { pq: s.pq, peerKey: s.peerKey, peerEpoch: s.peerEpoch, received: !!s.recvChain }; }, alice.webId) };
  if (!bobAfter.verified && bobAfter.warned && bobAfter.cached === replaced.pub && bobAfter.session?.pq === 1
      && bobAfter.session.peerKey === replaced.pub && bobAfter.session.peerEpoch === 2 && !bobAfter.session.received) {
    ok('before his next DM Bob sees the key change (verification cleared) and starts a new session with the X-Wing handshake');
  } else fail('Bob after the replace: ' + JSON.stringify({ ...bobAfter, cached: bobAfter.cached === replaced.pub,
    session: bobAfter.session && { ...bobAfter.session, peerKey: bobAfter.session.peerKey === replaced.pub } }));
  const peerNotice = await pageP.evaluate(() => {
    const bar = document.getElementById('peer-key-bar');
    const compare = bar?.querySelector('[data-action="compare"]');
    const dismiss = bar?.querySelector('[data-action="dismiss"]');
    const plainLeak = Object.keys(localStorage).some(k => k.includes('proxion_e2e_key_changed_'));
    return {
      visible: !!bar && !bar.hidden && getComputedStyle(bar).display !== 'none',
      role: bar?.getAttribute('role') || '',
      text: bar?.innerText || '',
      compare: compare?.textContent || '',
      dismiss: dismiss?.textContent || '',
      plainLeak,
    };
  });
  if (peerNotice.visible && peerNotice.role === 'status' && peerNotice.text.includes('Alice Restore')
      && peerNotice.compare === 'Compare safety number' && peerNotice.dismiss === 'Dismiss' && !peerNotice.plainLeak) {
    ok('Bob sees the persistent in-conversation key-change notice (role=status, sealed storage)');
  } else fail('Bob key-change notice: ' + JSON.stringify(peerNotice));
  await pageP.evaluate((rid) => document.getElementById('nav-' + rid)?.querySelector('.room-item-body')?.click(), roomId);
  const hiddenInRoom = await waitFor(pageP, () => {
    const bar = document.getElementById('peer-key-bar');
    return !!bar && bar.hidden;
  }, null, 10000);
  await openThread(pageP, alice.webId);
  const shownOnReturn = await waitFor(pageP, () => {
    const bar = document.getElementById('peer-key-bar');
    return !!bar && !bar.hidden && getComputedStyle(bar).display !== 'none';
  }, null, 10000);
  if (hiddenInRoom && shownOnReturn) ok('the key-change notice hides in other threads and reappears when reopening Alice DM');
  else fail('key-change notice thread switch: ' + JSON.stringify({ hiddenInRoom, shownOnReturn }));
  await pageP.evaluate(async () => { await (await import('./sealed-local.js')).appStorage.flush(); });
  await pageP.reload({ waitUntil: 'networkidle2', timeout: 30000 });
  if (!await waitFor(pageP, () => typeof window.proxionWebDm === 'object', null, 30000)) throw Error('Bob did not start after reload');
  if (!await waitFor(pageP, (w) => !!document.getElementById('nav-' + w), alice.webId, 20000)) throw Error('Alice DM missing after reload');
  await openThread(pageP, alice.webId);
  const persistedAfterReload = await waitFor(pageP, () => {
    const bar = document.getElementById('peer-key-bar');
    return !!bar && !bar.hidden && getComputedStyle(bar).display !== 'none';
  }, null, 15000);
  if (persistedAfterReload) ok('the key-change notice persists across reload');
  else fail('key-change notice did not persist across reload');
  await pageP.click('#peer-key-bar [data-action="compare"]');
  const verifyOpened = await waitFor(pageP, () => getComputedStyle(document.getElementById('e2e-verify-modal')).display !== 'none', null, 10000);
  if (!verifyOpened) fail('Compare safety number did not open verify modal');
  else {
    await pageP.click('#e2e-modal-verify');
    const clearedAfterVerify = await waitFor(pageP, () => {
      const bar = document.getElementById('peer-key-bar');
      return !!bar && bar.hidden && getComputedStyle(document.getElementById('e2e-verify-modal')).display === 'none';
    }, null, 10000);
    if (clearedAfterVerify && await isVerified(pageP, alice.webId)) ok('marking Alice verified clears the key-change notice');
    else fail('key-change notice after verify: ' + JSON.stringify({ clearedAfterVerify, verified: await isVerified(pageP, alice.webId) }));
  }
  await waitFor(pageP, () => !!document.getElementById('message-input') && !document.getElementById('message-input').disabled, null, 10000);
  if (await drainUntil(pageB, feedHas, 'dm-7')) ok('Alice reads the first DM Bob wrote after the replace on the new session');
  else fail('the browser with new keys never read dm-7');
  if (!await sendDm(pageB, 'dm-8')) throw Error('dm-8 was not delivered');
  if (await drainUntil(pageP, feedHas, 'dm-8')) ok('Bob reads Alice\'s reply on the new keys');
  else fail('Bob never read dm-8');
  if (!await sendDm(pageP, 'dm-9') || !await drainUntil(pageB, feedHas, 'dm-9')) fail('the DM did not keep going on the new keys');
  else ok('the DM keeps going in both directions on the new keys');
  const notices = await pageB.evaluate((t) => Array.from(document.querySelectorAll('#message-feed [id^="msg-"]')).filter((el) => el.innerText.includes(t)).length, undecryptable);
  if (notices === 1) ok('the unreadable DM is shown once');
  else fail('unreadable DM notices: ' + notices);
  await ctxA.close();

  if (errs.length) fail('page errors:\n    ' + errs.slice(0, 8).join('\n    '));
  else ok('no uncaught page errors');

  console.log(process.exitCode ? '\nSMOKE FAILED' : '\nSMOKE PASSED');
} catch (e) {
  fail(e && e.stack ? e.stack : String(e));
  console.log('\nSMOKE FAILED');
} finally {
  await cleanup();
}
