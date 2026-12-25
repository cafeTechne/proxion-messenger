// Invite-link join E2E. smoke_web_join pastes the invite into Join a room as a
// signed-in user; this one takes the path a new invitee takes: open the link
// signed out, sign in (an OIDC round-trip that drops ?join=), and still land in
// the room once the owner approves. A brand-new pod account has no display
// name, which used to hold the join forever.
//
//   node web/smoke_web_join_link.mjs
// Needs Chrome (or PROXION_CHROME), openssl, and npx (for CSS). Self-skips if the
// cert or CSS cannot be produced. Slower than the other smokes because the
// handshake travels through pod-notification polling.

import { existsSync } from 'fs';
import { resolve, join } from 'path';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';
import { startCss, provisionAccount } from './scripts/css-harness.mjs';
import { buildAndServeHttps, signIn, consentClick } from './scripts/e2e-signin.mjs';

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

let browser = null, served = null, css = null;
async function cleanup() {
  try { if (browser) await browser.close(); } catch { /**/ }
  try { if (served) served.server.close(); } catch { /**/ }
  try { if (css) css.stop(); } catch { /**/ }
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
  // Separate browser contexts so the two accounts have isolated cookies + sessions.
  const ctxA = await browser.createBrowserContext();
  const ctxB = await browser.createBrowserContext();
  const pageA = await ctxA.newPage();   // owner (Alice)
  const pageB = await ctxB.newPage();   // joiner (Bob)
  // Force advertised notification-channel setup to fail. The app must discover
  // requests and room changes via its normal polling fallback, including while
  // the owner is an idle/background tab during the joiner's OIDC round-trip.
  let unavailableChannels = 0;
  for (const page of [pageA, pageB]) {
    await page.setRequestInterception(true);
    page.on('request', request => {
      if (request.url().includes('/.notifications/')) {
        unavailableChannels++; request.abort('failed').catch(() => {});
      } else request.continue().catch(() => {});
    });
  }
  const errsA = [], errsB = [];
  pageA.on('pageerror', (e) => errsA.push('A: ' + e.message));
  pageB.on('pageerror', (e) => errsB.push('B: ' + e.message));
  const diag = (tag) => (m) => { const tx = m.text(); if (/\[diag\]|\[webjoin\]|\[pod\]/.test(tx)) console.log(`    ${tag} ${tx}`); };
  pageA.on('console', diag('A>'));
  pageB.on('console', diag('B>'));

  step = 'signin';
  await signIn(pageA, { appOrigin: served.origin, cssUrl: css.url, cookies: alice.cookies });
  ok('owner signed in');

  // ── Owner creates a room and grabs the invite ──
  step = 'create';
  const roomName = 'join-' + Math.random().toString(36).slice(2, 7);
  await pageA.evaluate(() => document.getElementById('create-room-btn').click());
  await pageA.waitForSelector('#room-name-input', { visible: true, timeout: 10000 });
  await pageA.type('#room-name-input', roomName);
  await pageA.click('#room-create-submit');
  await pageA.waitForFunction(() => { const el = document.getElementById('room-invite-url'); return el && (el.textContent || '').includes('?join='); }, { timeout: 15000 });
  const invite = await pageA.$eval('#room-invite-url', (el) => el.textContent.trim());
  ok(`owner created the room, invite minted`);

  // ── Joiner opens the invite link while signed out, then signs in ──
  step = 'request';
  {
    const cssHost = new URL(css.url).hostname;
    for (const [name, value] of Object.entries(bob.cookies)) await pageB.setCookie({ name, value, domain: cssHost, path: '/' });
    await pageB.goto(invite, { waitUntil: 'networkidle2', timeout: 30000 });
    await new Promise((r) => setTimeout(r, 1500));
    const pre = await pageB.evaluate(() => ({
      stash: (window.proxionAppStorage || localStorage).getItem('proxion_pending_join'),
      notice: !document.getElementById('ob-invite-notice')?.hidden,
    }));
    if (pre.stash && !pre.notice) ok('signed out: the invite is held for after sign-in, no "other gateway" notice');
    else fail(`landing: ${JSON.stringify(pre)}`);
    await pageB.evaluate((u) => { window.proxionWebLogin(u); }, css.url);
    await pageB.waitForSelector('input[name="webId"]', { timeout: 25000 });
    await pageB.click('input[name="webId"]');
    await consentClick(pageB, '#authorize');
    await pageB.waitForFunction(() => typeof window.proxionWebDm === 'object', { timeout: 20000 });
    const sent = await pageB.waitForFunction(() => !(window.proxionAppStorage || localStorage).getItem('proxion_pending_join')
      && document.getElementById('join-pending-banner')?.classList.contains('visible'), { timeout: 15000 })
      .then(() => true).catch(() => false);
    if (sent) ok('after sign-in the join request went out (pending banner shown)');
    else fail('the join request was never sent after sign-in');
  }

  // Use the actual subscription/poll lifecycle. Neither account is re-signed in
  // or manually drained to make the pending request or membership appear.
  const automatic = (page, check, arg) => page.waitForFunction(check, { timeout: 45000, polling: 300 }, arg)
    .then(() => true, () => false);

  // ── Owner discovers the request automatically, is prompted, and approves ──
  step = 'approve';
  const prompted = await automatic(pageA, () => { const m = document.getElementById('confirm-modal'); return !!m && getComputedStyle(m).display !== 'none'; });
  if (prompted) { await pageA.click('#confirm-ok'); ok('owner got the join prompt and approved'); }
  else fail('owner was never prompted to approve the join');

  // ── The joiner discovers the approval automatically and the room appears ──
  step = 'joined';
  await pageB.evaluate((n) => { window.__roomName = n; }, roomName);
  const joined = await automatic(pageB, () => Array.from(document.querySelectorAll('#room-list li, nav li')).some((el) => (el.textContent || '').includes(window.__roomName)));
  if (joined) ok('the room appeared in the joiner\'s sidebar');
  else fail('the room never appeared for the joiner');

  if (!prompted || !joined) throw Error('Automatic invite/approval funnel did not complete');
  step = 'returning-room-chat';
  await pageA.evaluate(() => document.getElementById('room-create-done-btn')?.click());
  const roomId = await pageB.evaluate(name => [...document.querySelectorAll('#room-list li')].find(row => row.textContent.includes(name)).id.slice(4), roomName);
  const openRoom = async page => { await page.bringToFront(); await page.evaluate(id => document.getElementById('nav-' + id)?.click(), roomId); };
  for (const page of [pageA, pageB]) {
    await page.reload({ waitUntil: 'load' });
    if (!await automatic(page, id => !!document.getElementById('nav-' + id), roomId)) throw Error('Room missing after reload');
    await openRoom(page);
  }
  const hello = 'returning-room-' + Date.now();
  await pageB.focus('#message-input'); await pageB.type('#message-input', hello); await pageB.keyboard.press('Enter');
  if (!await automatic(pageA, text => document.getElementById('message-feed')?.innerText.includes(text), hello)) throw Error('Restored room message did not arrive automatically');
  ok('owner/joiner reload restores the same room and real room messages arrive automatically');
  step = 'member-friend-and-dm';
  if (!await pageA.$eval('#members-panel', element => !!element.getClientRects().length)) await pageA.click('#members-toggle');
  if (!await automatic(pageA, peer => [...document.querySelectorAll('#members-list .member-item')].some(row => row.dataset.webid === peer), bob.webId)) throw Error('Joined member missing');
  const member = `.member-item[data-webid="${bob.webId}"]`;
  await pageA.waitForSelector('#members-list ' + member, { visible: true });
  await pageA.locator('#members-list ' + member).click({ button: 'right' });
  await pageA.waitForSelector('[data-member-add-friend]', { visible: true }); await pageA.click('[data-member-add-friend]');
  await pageA.waitForSelector('#add-peer-modal', { visible: true });
  if (await pageA.$eval('#add-peer-input', input => input.value) !== bob.webId) throw Error('Member Add friend selected another person');
  await pageA.click('#add-peer-submit-btn');
  await pageA.waitForSelector('#add-peer-modal', { hidden: true });
  if (!await automatic(pageB, peer => window.proxionWebFriends?.stateFor(peer).state === 'incoming', alice.webId)) throw Error('Member Add friend request did not appear');
  await pageB.evaluate(peer => [...document.querySelectorAll('[data-bf-action="accept"]')].find(row => row.dataset.peer === peer)?.click(), alice.webId);
  if (!await automatic(pageA, peer => window.proxionWebFriends?.stateFor(peer).state === 'friends', bob.webId)) throw Error('Accepted member friendship did not settle');
  await openRoom(pageA);
  if (!await pageA.$eval('#members-panel', element => !!element.getClientRects().length)) await pageA.click('#members-toggle');
  await pageA.waitForSelector('#members-list ' + member, { visible: true });
  await pageA.locator('#members-list ' + member).click();
  await pageA.waitForSelector('#profile-dm-btn', { visible: true }); await pageA.click('#profile-dm-btn');
  const dm = 'member-dm-' + Date.now(); await pageA.focus('#message-input'); await pageA.type('#message-input', dm); await pageA.keyboard.press('Enter');
  if (!await automatic(pageB, peer => !!document.getElementById('nav-' + peer), alice.webId)) throw Error('Member DM conversation missing');
  await pageB.evaluate(peer => document.getElementById('nav-' + peer).click(), alice.webId);
  if (!await automatic(pageB, text => document.getElementById('message-feed')?.innerText.includes(text), dm)) throw Error('Member-to-DM text did not arrive');
  ok('room member Add friend, live acceptance and profile Send DM complete without another sign-in');

  ok(`automatic polling fallback completed with ${unavailableChannels} unavailable notification-channel requests`);
  if (errsA.length || errsB.length) fail('page errors:\n    ' + [...errsA, ...errsB].slice(0, 6).join('\n    '));
  else ok('no uncaught page errors on either side');

  console.log(process.exitCode ? '\nSMOKE FAILED' : '\nSMOKE PASSED');
} catch (e) {
  fail(e && e.stack ? e.stack : String(e));
  console.log('\nSMOKE FAILED');
} finally {
  await cleanup();
}
