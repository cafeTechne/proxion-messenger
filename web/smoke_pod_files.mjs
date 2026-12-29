// Two real browser accounts: a file sent through the sender's pod arrives
// intact, is unreadable to others, and leaves the pod once saved.
import { existsSync, mkdtempSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { startCss, provisionAccount } from './scripts/css-harness.mjs';
import { buildAndServeHttps, signIn } from './scripts/e2e-signin.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';
const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)));
const chrome = [process.env.PROXION_CHROME, '/usr/bin/chromium', '/usr/bin/google-chrome'].find(path => path && existsSync(path));
if (!chrome) skipSmoke('Set PROXION_CHROME to a Chromium executable.');
let browser, css, served, step = 'start';
const ok = text => console.log('  ✓ ' + text);
const wait = (page, fn, value, timeout = 60000) => page.waitForFunction(fn, { timeout, polling: 300 }, value);
const sha = data => createHash('sha256').update(data).digest('hex');
try {
    served = await buildAndServeHttps(HERE, join(HERE, 'scripts/build-web.mjs'));
    css = await startCss({ allowSelfSignedClientId: true });
    const stamp = Date.now();
    const alice = await provisionAccount(css.url, { email: `files-alice-${stamp}@test.example`, password: 'pw-12345678', label: 'alice' });
    const bob = await provisionAccount(css.url, { email: `files-bob-${stamp}@test.example`, password: 'pw-12345678', label: 'bob' });
    browser = await puppeteer.launch({ executablePath: chrome, headless: 'new', args: ['--no-sandbox', '--disable-gpu', '--ignore-certificate-errors'] });
    const a = await (await browser.createBrowserContext()).newPage(), b = await (await browser.createBrowserContext()).newPage();
    const errors = [], writes = [];
    for (const page of [a, b]) page.on('pageerror', error => errors.push(error.message));
    a.on('request', request => { if (request.method() === 'PUT' && request.url().includes('/proxion/files/')) writes.push(request.url()); });
    await signIn(a, { appOrigin: served.origin, cssUrl: css.url, cookies: alice.cookies });
    await signIn(b, { appOrigin: served.origin, cssUrl: css.url, cookies: bob.cookies });
    for (const page of [a, b]) await wait(page, () => window.proxionWebFriends?.view().ready);

    step = 'friends';
    await a.evaluate(() => document.getElementById('browser-add-friend-btn').click());
    await a.type('#add-peer-input', bob.webId); await a.click('#add-peer-submit-btn');
    await wait(b, peer => window.proxionWebFriends.stateFor(peer).state === 'incoming', alice.webId);
    await b.evaluate(peer => [...document.querySelectorAll('[data-bf-action="accept"]')].find(el => el.dataset.peer === peer).click(), alice.webId);
    await wait(a, peer => window.proxionWebFriends.stateFor(peer).state === 'friends', bob.webId);
    await a.evaluate(peer => [...document.querySelectorAll('[data-bf-action="message"]')].find(el => el.dataset.peer === peer).click(), bob.webId);
    await a.type('#message-input', 'hello'); await a.keyboard.press('Enter');
    await wait(b, peer => !!document.getElementById('nav-' + peer), alice.webId);
    await b.evaluate(peer => document.getElementById('nav-' + peer).click(), alice.webId);
    await wait(b, () => document.getElementById('message-feed')?.innerText.includes('hello'));
    ok('two accounts can message each other');

    step = 'send';
    const dir = mkdtempSync(join(tmpdir(), 'pod-file-')), source = join(dir, 'report.pdf');
    const data = Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(9 * 1024 * 1024)]); writeFileSync(source, data);
    await (await a.$('#file-input')).uploadFile(source);
    await a.waitForSelector('#file-confirm-modal', { visible: true });
    await a.click('#file-confirm-pod'); await a.click('#file-confirm-ok');
    await wait(b, () => !!document.querySelector('#message-feed [data-dm-asset]:not(:disabled)'), null, 120000);
    if (writes.filter(url => /\/b-\d+$/.test(url)).length !== 3) throw Error('Expected three blocks: ' + writes.join('\n'));
    const block = writes.find(url => url.endsWith('/b-0'));
    const anonymous = await fetch(block);
    if (![401, 403].includes(anonymous.status)) throw Error('A stored block is publicly readable: ' + anonymous.status);
    const stored = await a.evaluate(async url => new Uint8Array(await (await (await import('./auth.js')).solidSession.fetch(url)).arrayBuffer()).slice(0, 8), block);
    if (Buffer.from(Object.values(stored)).toString().startsWith('%PDF')) throw Error('The pod holds plaintext');
    ok('the file is stored encrypted on the sender pod, readable only with access');

    step = 'save';
    const downloads = mkdtempSync(join(tmpdir(), 'pod-file-dl-'));
    const cdp = await b.createCDPSession();
    const { targetInfo } = await cdp.send('Target.getTargetInfo');
    const top = await browser.target().createCDPSession();
    await top.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, browserContextId: targetInfo.browserContextId });
    await b.click('#message-feed [data-dm-asset]');
    const end = Date.now() + 120000;
    while (Date.now() < end && !readdirSync(downloads).includes('report.pdf')) await new Promise(r => setTimeout(r, 300));
    if (sha(readFileSync(join(downloads, 'report.pdf'))) !== sha(data)) throw Error('Saved bytes differ');
    ok('the recipient saved the exact bytes');

    step = 'cleanup';
    let status = 0;
    while (Date.now() < end) {
        status = await a.evaluate(async url => (await (await import('./auth.js')).solidSession.fetch(url, { cache: 'no-store' })).status, block);
        if (status === 404) break;
        await new Promise(r => setTimeout(r, 500));
    }
    if (status !== 404) throw Error('The block is still on the sender pod: ' + status);
    ok('saving removed the file from the sender pod');
    if (errors.length) throw Error('Page errors: ' + errors.join('\n'));
    console.log('\nSMOKE PASSED');
} catch (error) { console.error(`  ✗ [${step}] ${error.stack || error}`); process.exitCode = 1; }
finally {
    try { await browser?.close(); } catch { /* cleanup */ }
    try { served?.server.close(); } catch { /* cleanup */ }
    try { css?.stop(); } catch { /* cleanup */ }
}
