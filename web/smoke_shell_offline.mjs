// Boot the real static app twice, then disable HTTP cache and network access.
// A refactored import omitted from the shell must fail this offline reload.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const chrome = [process.env.PROXION_CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium'].find(path => path && existsSync(path));
if (!chrome) skipSmoke('Set PROXION_CHROME to a browser executable.');
const build = mkdtempSync(join(tmpdir(), 'proxion-offline-shell-'));
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.jsonld': 'application/ld+json',
    '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
let browser, server;
try {
    execFileSync(process.execPath, [join(HERE, 'scripts/build-web.mjs'), HERE, build], { stdio: 'pipe' });
    server = createServer((request, response) => {
        const path = resolve(build, '.' + new URL(request.url, 'http://fixture/').pathname.replace(/\/$/, '/index.html'));
        if (!path.startsWith(build + sep) || !existsSync(path) || !statSync(path).isFile()) { response.writeHead(404).end(); return; }
        response.writeHead(200, { 'Content-Type': types[extname(path)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
        response.end(readFileSync(path));
    });
    // This loopback origin is secure in browsers and exercises production SW
    // caching, unlike localhost/127.0.0.1 where development caching is disabled.
    await new Promise((resolveReady, reject) => { server.once('error', reject); server.listen(0, '127.0.0.2', resolveReady); });
    const origin = `http://127.0.0.2:${server.address().port}/`;
    browser = await puppeteer.launch({ executablePath: chrome, headless: 'new', args: ['--no-sandbox', '--disable-gpu'] });
    const page = await browser.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setCacheEnabled(false);
    await page.goto(origin, { waitUntil: 'load' });
    const booted = () => window.proxionTransport?.mode === 'web' && typeof window.proxionWebLogin === 'function';
    await page.waitForFunction(booted, { timeout: 15000, polling: 200 });
    await page.waitForFunction(async () => {
        const registration = await navigator.serviceWorker.getRegistration();
        if (!navigator.serviceWorker.controller || registration?.installing || registration?.waiting) return false;
        const cache = await caches.open((await caches.keys()).find(name => name.startsWith('proxion-shell-')));
        return !!(await cache.match(new URL('call-preview.js', location.href).href))
            && !!(await cache.match(new URL('browser-dm-file-policy.mjs', location.href).href))
            && !!(await cache.match(new URL('device-capture.js', location.href).href));
    }, { timeout: 20000, polling: 200 });
    const before = await page.evaluate(() => performance.timeOrigin);
    await page.setOfflineMode(true);
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(booted, { timeout: 15000, polling: 200 });
    assert(await page.evaluate(previous => performance.timeOrigin !== previous && !!navigator.serviceWorker.controller, before));
    assert.equal(await page.evaluate(async () => typeof (await import('./call-preview.js')).createCallPreview), 'function');
    assert.equal(await page.evaluate(async () => typeof (await import('./device-capture.js')).capturePreferredMedia), 'function');
    assert.equal(await page.evaluate(async () => (await import('./browser-dm-file-policy.mjs')).browserDmFileMode(document)), 'direct');
    assert.deepEqual(errors, []);
    console.log('SMOKE PASSED: real static app and extracted capture modules boot offline with production CSP and HTTP cache disabled');
} finally {
    await browser?.close();
    if (server) await new Promise(resolveClosed => server.close(resolveClosed));
    rmSync(build, { recursive: true, force: true });
}
