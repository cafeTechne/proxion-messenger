// Throwaway Solid account: capacity, deliberate cleanup, and a failed room
// write across reload. Quota responses are injected at the browser boundary.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { startCss, provisionAccount, makeAuthSession } from './scripts/css-harness.mjs';
import { buildAndServeHttps, signIn } from './scripts/e2e-signin.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)));
const chrome = [process.env.PROXION_CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(existsSync);
if (!chrome) skipSmoke('Chrome unavailable; set PROXION_CHROME.');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let browser, css, served, downloads, page, step = 'setup';
try {
    served = await buildAndServeHttps(HERE, join(HERE, 'scripts/build-web.mjs'), { keepLocalPodCsp: true });
    if (!served) skipSmoke('HTTPS build unavailable.');
    css = await startCss({ allowSelfSignedClientId: true });
    const account = await provisionAccount(css.url, { email: `storage-${Date.now()}@test.example`, password: 'pw-12345678', label: 'storage' });
    const session = await makeAuthSession(account), root = account.storageRoot;
    const asset = root + 'proxion/rooms/retained/files/message/old.txt';
    assert((await session.fetch(asset, { method: 'PUT', headers: { 'Content-Type': 'text/plain' }, body: 'keep-this-file' })).ok);
    downloads = mkdtempSync(join(tmpdir(), 'proxion-storage-download-'));
    browser = await puppeteer.launch({ executablePath: chrome, headless: 'new', args: ['--no-sandbox', '--disable-gpu', '--ignore-certificate-errors'] });
    const context = await browser.createBrowserContext(), errors = [];
    page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await signIn(page, { appOrigin: served.origin, cssUrl: css.url, cookies: account.cookies });
    await page.bringToFront();
    const cdp = await page.createCDPSession();
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, browserContextId: context.id });
    step = 'create room';
    await page.evaluate(() => document.getElementById('create-room-btn').click());
    await page.waitForSelector('#room-name-input', { visible: true });
    await page.type('#room-name-input', 'Storage journey'); await page.click('#room-create-submit');
    await page.waitForFunction(() => document.getElementById('room-invite-url')?.textContent.includes('?join='), { polling: 100 });
    const invite = await page.$eval('#room-invite-url', el => el.textContent.trim());
    const roomId = decodeURIComponent(new URL(invite).searchParams.get('join').split('~')[0]);
    await page.click('#room-create-done-btn');

    let refuse = false, refusalStatus = 413, refusedWrites = 0, deletes = 0;
    const source = root + '.storage-report', ns = 'http://www.w3.org/ns/solid/terms#';
    await page.setRequestInterception(true);
    page.on('request', request => {
        const url = request.url(), method = request.method();
        const headers = { 'Access-Control-Allow-Origin': new URL(served.origin).origin,
            'Access-Control-Expose-Headers': 'Link,Content-Length,ETag', 'Access-Control-Allow-Credentials': 'true' };
        if (url === root && method === 'HEAD') return void request.respond({ status: 200, headers: { ...headers, Link: `<${source}>; rel="${ns}storageDescription"` } });
        if (url === source && method === 'OPTIONS') return void request.respond({ status: 204, headers: { ...headers, 'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS', 'Access-Control-Allow-Headers': request.headers()['access-control-request-headers'] || '*' } });
        if (url === source) return void request.respond({ status: 200, contentType: 'application/ld+json', headers,
            body: JSON.stringify({ '@id': root, [ns + 'storageUsage']: [{ '@value': 64 }], [ns + 'storageQuota']: [{ '@value': 128 }] }) });
        if (url === asset && method === 'DELETE') deletes++;
        if (refuse && method === 'PATCH' && url.includes('/proxion/rooms/' + roomId + '/')) {
            refusedWrites++; return void request.respond({ status: refusalStatus, headers, body: refusalStatus === 413 ? 'Quota exceeded by 64 bytes during write' : 'Insufficient Storage' });
        }
        void request.continue();
    });
    step = 'capacity and stored file';
    await page.click('#settings-btn'); await page.click('[data-settings-target="settings-sec-pod"]');
    await page.focus('#pod-capacity-refresh'); await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.getElementById('pod-capacity-used').textContent === '64 bytes', { polling: 100, timeout: 15000 });
    assert.equal(await page.$eval('#pod-capacity-limit', el => el.textContent), '128 bytes');
    assert.equal(await page.$eval('#pod-capacity-remaining', el => el.textContent), '64 bytes');
    await page.click('#asset-inventory-refresh');
    await page.waitForSelector('#asset-inventory-rooms option[value="retained"]');
    await page.select('#asset-inventory-rooms', 'retained');
    await page.waitForSelector('[data-asset-inventory-path="files/"]'); await page.click('[data-asset-inventory-path="files/"]');
    await page.waitForSelector('[data-asset-inventory-path="files/message/"]'); await page.click('[data-asset-inventory-path="files/message/"]');
    await page.waitForSelector('[data-asset-download]:not([disabled])');
    await page.click('[data-asset-download]');
    const deadline = Date.now() + 15000;
    while (!existsSync(join(downloads, 'old.txt')) && Date.now() < deadline) await sleep(100);
    assert.equal(readFileSync(join(downloads, 'old.txt'), 'utf8'), 'keep-this-file');
    console.log('✓ Provider capacity and exact stored-file download');

    step = 'cancel and conflicting delete';
    await page.click('[data-asset-remove]'); await page.waitForSelector('#confirm-modal', { visible: true });
    assert.match(await page.$eval('#confirm-msg', el => el.textContent), /old.txt.*retained/);
    assert.equal(await page.$eval('#confirm-ok', el => el.disabled), true);
    await page.keyboard.press('Escape');
    assert.equal(deletes, 0); assert((await session.fetch(asset, { method: 'HEAD' })).ok);
    await page.click('[data-asset-remove]'); await page.waitForSelector('#confirm-modal', { visible: true });
    assert((await session.fetch(asset, { method: 'PUT', headers: { 'Content-Type': 'text/plain' }, body: 'changed-file' })).ok);
    await page.click('#confirm-check'); await page.click('#confirm-ok');
    await page.waitForFunction(() => document.getElementById('asset-inventory-status').textContent.includes('changed'), { polling: 100 });
    assert.equal(deletes, 0);
    await page.select('#asset-inventory-sort', 'size');
    await page.waitForFunction(() => document.querySelector('#asset-inventory-results')?.textContent.includes('12 bytes'), { polling: 100 });
    await page.click('[data-asset-remove]'); await page.waitForSelector('#confirm-modal', { visible: true });
    await page.click('#confirm-check'); await page.click('#confirm-ok');
    await page.waitForFunction(() => document.getElementById('asset-inventory-status').textContent.includes('was removed'), { polling: 100 });
    assert.equal(deletes, 1); assert.equal((await session.fetch(asset, { method: 'HEAD' })).status, 404);
    console.log('✓ Cancel, version conflict, and explicitly confirmed conditional removal');

    step = 'storage refusal'; await page.keyboard.press('Escape');
    await page.click('#nav-' + roomId);
    await page.waitForFunction(() => !document.getElementById('message-input').disabled, { polling: 100 });
    refuse = true;
    await page.type('#message-input', 'Retry this message without reloading'); await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.getElementById('pod-storage-banner').classList.contains('visible'), { polling: 100 });
    const count = () => page.evaluate(async () => (await import('./podqueue.js')).podQueueCount());
    const waitCount = async expected => {
        const end = Date.now() + 15000;
        while (Date.now() < end) { if (await count() === expected) return; await sleep(100); }
        assert.equal(await count(), expected);
    };
    await waitCount(1); assert.equal(refusedWrites, 1);
    await page.setViewport({ width: 320, height: 640 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1));
    await page.setViewport({ width: 1280, height: 800 });
    await page.focus('#message-input'); await page.type('#message-input', 'Another retained message on this full pod'); await page.keyboard.press('Enter');
    await waitCount(2); assert.equal(refusedWrites, 1);
    refuse = false;
    await page.click('#message-feed .msg-pod-note .msg-retry-btn'); await waitCount(0);
    refuse = true; refusalStatus = 507;
    await page.focus('#message-input'); await page.type('#message-input', 'Retain this message through full storage'); await page.keyboard.press('Enter');
    await waitCount(1); assert.equal(refusedWrites, 2);
    refuse = false;
    await page.evaluate(async url => (await import('./auth.js')).solidSession.fetch(url, { method: 'HEAD' }), root);
    await sleep(6000); assert.equal(await count(), 1); assert.equal(refusedWrites, 2);
    step = 'reload and explicit retry';
    await page.reload({ waitUntil: 'networkidle2' });
    await page.waitForFunction(() => document.getElementById('pod-storage-banner').classList.contains('visible'), { polling: 100 });
    await waitCount(1); await page.click('#pod-storage-retry'); await waitCount(0);
    await page.click('#nav-' + roomId);
    await page.waitForFunction(() => document.getElementById('message-feed').textContent.includes('Retain this message through full storage'), { polling: 100 });
    assert.deepEqual(errors, []);
    console.log('✓ Quota-specific 413 and HTTP 507: individual retry, healthy reads, reload, and explicit queue retry preserve delivery');
} catch (error) {
    console.error(`✗ ${step}:`, error);
    if (page) console.error(await page.evaluate(async () => ({ capacity: document.getElementById('pod-capacity-status')?.textContent, used: document.getElementById('pod-capacity-used')?.textContent, storage: document.getElementById('pod-storage-text')?.textContent, error: document.getElementById('room-create-error')?.textContent, report: await (await import('./pod-capacity.js')).readPodCapacity({ root: (await import('./auth.js')).podStorageRoot(), fetch: (await import('./auth.js')).solidSession.fetch }), root: (await import('./auth.js')).podStorageRoot(), headLink: (await (await import('./auth.js')).solidSession.fetch((await import('./auth.js')).podStorageRoot(), {method:'HEAD'})).headers.get('link') })));
    process.exitCode = 1;
} finally {
    await browser?.close(); served?.server.close(); css?.stop();
    if (downloads) rmSync(downloads, { recursive: true, force: true });
    for (const dir of [served?.buildDir, served?.certDir]) if (dir) rmSync(dir, { recursive: true, force: true });
}
