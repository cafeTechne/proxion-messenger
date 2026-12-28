// End-to-end encrypted rooms in the browser build, on a throwaway CSS pod with
// three real accounts. The host creates a room (encrypted by default), two
// members join, and they talk. The pod holds only ciphertext: no message text in
// the Long Chat day file and no plain per-message copies. After the host rotates
// the key without one member, that member can still read the older messages but
// not the new ones, even with read access to the pod.
//
//   node web/smoke_room_e2e.mjs
import { existsSync } from 'fs';
import { resolve, join } from 'path';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';
import { startCss, provisionAccount } from './scripts/css-harness.mjs';
import { buildAndServeHttps, signIn } from './scripts/e2e-signin.mjs';

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)));
const CHROME = [process.env.PROXION_CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium',
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
  .filter(Boolean).find((p) => existsSync(p));
if (!CHROME) skipSmoke('No Chrome found; set PROXION_CHROME.');

let step = 'init', browser = null, served = null, css = null;
const ok = (m) => console.log(`  \u2713 ${m}`);
const tag = () => Math.random().toString(36).slice(2, 8);
const waitFor = (page, fn, arg, ms = 20000) => page.waitForFunction(fn, { timeout: ms, polling: 500 }, arg).then(() => true, () => false);
const seesText = (txt) => Array.from(document.querySelectorAll('#message-feed .message')).some((el) => (el.textContent || '').includes(txt));
const promptOpen = () => { const m = document.getElementById('confirm-modal'); return !!m && getComputedStyle(m).display !== 'none'; };

async function openRoom(page, id) {
  await page.waitForFunction(rid => !!document.getElementById('nav-' + rid), { timeout: 30000 }, id);
  await page.evaluate((rid) => document.getElementById('nav-' + rid).querySelector('.room-item-body').click(), id);
  await waitFor(page, () => !!document.getElementById('message-input') && !document.getElementById('message-input').disabled, null, 10000);
}
async function send(page, text) {
  await page.focus('#message-input'); await page.type('#message-input', text); await page.keyboard.press('Enter');
}
async function requestJoin(page, invite) {
  await page.evaluate(() => document.getElementById('join-room-btn').click());
  await page.waitForSelector('#join-room-input', { visible: true, timeout: 10000 });
  await page.type('#join-room-input', invite);
  await page.click('#join-room-submit-btn');
  if (!await waitFor(page, () => document.getElementById('join-pending-banner')?.classList.contains('visible'), null, 15000)) throw Error('join request not sent');
}
// Reads a resource with the signed-in session, the way any member's client could.
const podGet = (page, url) => page.evaluate(async (u) => {
  const res = await (await import('./auth.js')).solidSession.fetch(u, { cache: 'no-store' });
  return { status: res.status, text: res.ok ? await res.text() : '' };
}, url);
const refresh = (page, id) => page.evaluate((rid) => window.proxionWebRooms?.refresh(rid), id).catch(() => {});

try {
  step = 'serve';
  served = await buildAndServeHttps(HERE, join(HERE, 'scripts', 'build-web.mjs'));
  if (!served) skipSmoke('could not build/serve over https (openssl?).');
  step = 'css';
  css = await startCss({ allowSelfSignedClientId: true }).catch(() => null);
  if (!css) skipSmoke('no CSS pod available.');
  const stamp = Date.now();
  const accounts = {};
  for (const name of ['alice', 'bob', 'carol']) accounts[name] = await provisionAccount(css.url, { email: `${name}-${stamp}@test.example`, password: 'pw-12345678', label: name });
  browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox', '--disable-gpu', '--ignore-certificate-errors'] });
  const pages = {}, errs = [];
  for (const name of Object.keys(accounts)) {
    pages[name] = await (await browser.createBrowserContext()).newPage();
    pages[name].on('pageerror', (e) => errs.push(`${name}: ${e.message}`));
    await signIn(pages[name], { appOrigin: served.origin, cssUrl: css.url, cookies: accounts[name].cookies });
  }
  const { alice: host, bob, carol } = pages;
  ok('three accounts signed in on a CSS pod');

  step = 'create';
  await host.evaluate(() => document.getElementById('create-room-btn').click());
  await host.waitForSelector('#room-name-input', { visible: true, timeout: 10000 });
  if (!await host.evaluate(() => { const t = document.getElementById('room-e2e-toggle'); return t.checked && !document.getElementById('room-e2e-row').hidden; })) throw Error('encryption is not offered on by default');
  await host.type('#room-name-input', 'e2e-' + tag());
  await host.click('#room-create-submit');
  await host.waitForFunction(() => (document.getElementById('room-invite-url')?.textContent || '').includes('?join='), { timeout: 20000 });
  const invite = await host.$eval('#room-invite-url', (el) => el.textContent.trim());
  const roomId = decodeURIComponent(new URL(invite).searchParams.get('join').split('~')[0]);
  const container = await host.evaluate(async (id) => (await import('./longchat.js')).chatRootUrl((await import('./auth.js')).podStorageRoot(), id), roomId);
  const pointer = await podGet(host, container + 'keys/current.json');
  if (pointer.status !== 200 || JSON.parse(pointer.text).epoch !== 0) throw Error('no signed room key pointer: ' + pointer.status);
  await host.click('#room-create-done-btn');
  ok('the host creates an encrypted room (on by default) with a signed key pointer in the room container');

  step = 'join';
  await requestJoin(bob, invite);
  await requestJoin(carol, invite);
  for (let i = 0; i < 2; i++) {
    if (!await waitFor(host, promptOpen, null, 40000)) throw Error('join prompt ' + (i + 1) + ' never appeared');
    await host.click('#confirm-ok');
    await waitFor(host, () => !(() => { const m = document.getElementById('confirm-modal'); return !!m && getComputedStyle(m).display !== 'none'; })(), null, 10000);
  }
  for (const page of [bob, carol]) if (!await waitFor(page, (id) => !!document.getElementById('nav-' + id), roomId, 40000)) throw Error('a member never got the room');
  ok('both members were approved and joined');

  step = 'talk';
  for (const page of [host, bob, carol]) await openRoom(page, roomId);
  const early = 'early-secret-' + tag();
  await send(bob, early);
  for (const [name, page] of [['host', host], ['carol', carol]]) {
    let seen = false;
    for (let i = 0; i < 20 && !seen; i++) { await refresh(page, roomId); seen = await waitFor(page, seesText, early, 1500); }
    if (!seen) throw Error(name + ' never read the member\'s message');
  }
  const fromHost = 'host-secret-' + tag();
  await send(host, fromHost);
  if (!await waitFor(bob, seesText, fromHost, 20000)) { await refresh(bob, roomId); if (!await waitFor(bob, seesText, fromHost, 15000)) throw Error('member never read the host\'s message'); }
  ok('members and the host read each other\'s messages');

  step = 'pod-blind';
  const day = await podGet(bob, (await host.evaluate(async (c) => (await import('./longchat.js')).dayFileAt(c, new Date().toISOString()), container)));
  if (day.status !== 200) throw Error('day file unreadable: ' + day.status);
  if (day.text.includes(early) || day.text.includes(fromHost)) throw Error('the day file holds message text in the clear');
  if (!day.text.includes('proxion-room-e2e:v1')) throw Error('the day file holds no sealed messages');
  const hostMessageId = await host.evaluate((text) => {
    const el = Array.from(document.querySelectorAll('#message-feed [id^="msg-"]')).find((node) => node.textContent.includes(text));
    return el ? el.id.slice(4) : null;
  }, fromHost);
  const copy = await podGet(host, container + 'messages/' + hostMessageId + '.jsonld');
  const ownCopy = await host.evaluate(async (id) => {
    const root = (await import('./auth.js')).podStorageRoot();
    const res = await (await import('./auth.js')).solidSession.fetch(`${root}proxion/rooms/${id.room}/messages/${id.message}.jsonld`, { cache: 'no-store' });
    return res.status;
  }, { room: roomId, message: hostMessageId });
  if (copy.status === 200 || ownCopy === 200) throw Error('a plain per-message copy was written');
  ok('the pod holds only sealed messages: no text in the day file and no plain per-message copy');

  step = 'rotate';
  // The host re-keys the room without Carol (as a removal does) but leaves her pod
  // access in place, so only the encryption keeps her out.
  const members = await host.evaluate(async () => [(await import('./auth.js')).solidSession.info.webId]);
  const bobId = await bob.evaluate(async () => (await import('./auth.js')).solidSession.info.webId);
  const rotated = await host.evaluate(async ({ c, keep }) => (await import('./pod.js')).podRoomKeys.sync(c, keep), { c: container, keep: [...members, bobId] });
  if (!rotated?.ok || rotated.epoch !== 1) throw Error('rotation failed: ' + JSON.stringify(rotated));
  const late = 'late-secret-' + tag();
  await send(bob, late);
  let hostSaw = false;
  for (let i = 0; i < 20 && !hostSaw; i++) { await refresh(host, roomId); hostSaw = await waitFor(host, seesText, late, 1500); }
  if (!hostSaw) throw Error('the host could not read a message after rotation');
  await carol.reload({ waitUntil: 'networkidle2' });
  await openRoom(carol, roomId);
  let locked = false;
  for (let i = 0; i < 20 && !locked; i++) {
    await refresh(carol, roomId);
    locked = await waitFor(carol, () => !!document.querySelector('#message-feed .msg-undecryptable'), null, 1500);
  }
  const carolView = await carol.evaluate(({ early, late }) => ({ early: (document.getElementById('message-feed')?.textContent || '').includes(early),
    late: (document.getElementById('message-feed')?.textContent || '').includes(late) }), { early, late });
  if (!locked || carolView.late || !carolView.early) throw Error('after rotation: ' + JSON.stringify({ locked, ...carolView }));
  ok('after the host rotates the key without Carol, she still reads earlier messages but not new ones');

  step = 'start-over';
  // The host signs in on a device with no keys and no backup.
  await host.browserContext().close();
  const fresh = await (await browser.createBrowserContext()).newPage();
  fresh.on('pageerror', (e) => errs.push(`fresh host: ${e.stack || e.message}`));
  const signedIn = signIn(fresh, { appOrigin: served.origin, cssUrl: css.url, cookies: accounts.alice.cookies });
  signedIn.catch(() => {});
  if (!await waitFor(fresh, () => getComputedStyle(document.getElementById('key-restore-modal') || document.body).display === 'flex', null, 60000)) throw Error('no warning before replacing the account keys');
  if (!await fresh.evaluate(() => /another device/.test(document.getElementById('key-restore-intro').textContent))) throw Error('the warning does not mention the other device');
  await fresh.click('#key-restore-cancel-btn');
  await fresh.waitForSelector('#confirm-ok', { visible: true });
  await fresh.click('#confirm-ok');
  await signedIn;
  ok('a new device is warned before its keys replace the published ones');
  await openRoom(fresh, roomId);
  const after = 'after-secret-' + tag();
  let rekeyed = false;
  for (let i = 0; i < 30 && !rekeyed; i++) {
    const p = await podGet(fresh, container + 'keys/current.json');
    rekeyed = p.status === 200 && JSON.parse(p.text).epoch === 2;
    if (!rekeyed) await new Promise((r) => setTimeout(r, 1000));
  }
  if (!rekeyed) throw Error('the room got no new key');
  await openRoom(bob, roomId);
  await send(bob, after);
  let read = false;
  for (let i = 0; i < 20 && !read; i++) { await refresh(fresh, roomId); read = await waitFor(fresh, seesText, after, 1500); }
  if (!read) throw Error('the host could not read a message after starting over');
  ok('opening the room gives it a new key, and members and the host read each other again');

  step = 'delete';
  await fresh.click('#chat-header-overflow-btn').catch(() => {});
  await fresh.evaluate(() => document.getElementById('delete-room-btn').click());
  await fresh.waitForSelector('#confirm-ok', { visible: true });
  if (!await fresh.evaluate(() => /permanently erased/.test(document.getElementById('confirm-modal').textContent))) throw Error('the confirmation does not say the room is erased');
  await fresh.click('#confirm-ok');
  if (!await fresh.evaluate(() => getComputedStyle(document.getElementById('room-delete-modal')).display === 'flex' && /Deleting/.test(document.getElementById('room-delete-title').textContent))) throw Error('nothing says the room is being deleted');
  if (!await waitFor(fresh, () => getComputedStyle(document.getElementById('room-delete-modal')).display === 'none' && /Room deleted\./.test(document.getElementById('message-feed').textContent), null, 60000)) throw Error('the owner is not told the room was deleted: ' + await fresh.evaluate(() => document.getElementById('message-feed').textContent.slice(0, 200)));
  if (await fresh.evaluate(() => /by its owner/.test(document.getElementById('message-feed').textContent))) throw Error('the owner is told their room was deleted by its owner');
  let left = null;
  for (let i = 0; i < 40; i++) {
    left = [(await podGet(fresh, container)).status, (await podGet(fresh, container + 'room.json')).status, (await podGet(fresh, container + 'keys/current.json')).status];
    if (left.every((s) => s === 404)) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (!left.every((s) => s === 404)) throw Error('the room folder is still in the pod: ' + left);
  if (!await waitFor(bob, (id) => !document.getElementById('nav-' + id), roomId, 40000)) { await bob.reload({ waitUntil: 'networkidle2' }); if (!await waitFor(bob, (id) => typeof window.proxionWebRooms === 'object' && !document.getElementById('nav-' + id), roomId, 40000)) throw Error('a member still has the deleted room'); }
  ok('deleting the room erases its folder from the pod and members lose it');

  if (await fresh.evaluate(() => getComputedStyle(document.getElementById('join-voice-btn')).display !== 'none')) throw Error('the header still offers to join voice in a deleted room');
  if (errs.length) throw Error('page errors: ' + errs.join(' | '));
  ok('no uncaught page errors');
  console.log('SMOKE PASSED');
} catch (error) {
  console.error(`  \u2717 [${step}] ${error.stack || error}`);
  process.exitCode = 1;
} finally {
  try { if (browser) await browser.close(); } catch { /**/ }
  try { if (served) served.server.close(); } catch { /**/ }
  try { if (css) css.stop(); } catch { /**/ }
}
