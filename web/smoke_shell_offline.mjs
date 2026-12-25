// Boot the real static app twice, then disable HTTP cache and network access.
// A refactored import omitted from the shell must fail this offline reload.
// With --bundle (or PROXION_SHELL_BUNDLE=1) the app is the production bundle
// (scripts/bundle-web.mjs).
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
import { shellList } from './scripts/bundle-web.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const chrome = [process.env.PROXION_CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium'].find(path => path && existsSync(path));
if (!chrome) skipSmoke('Set PROXION_CHROME to a browser executable.');
const BUNDLE = process.argv.includes('--bundle') || process.env.PROXION_SHELL_BUNDLE === '1';
const work = mkdtempSync(join(tmpdir(), 'proxion-offline-shell-'));
const build = join(work, 'site');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.jsonld': 'application/ld+json',
    '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
let browser, server;
try {
    let src = HERE;
    if (BUNDLE) {
        src = join(work, 'bundle');
        execFileSync(process.execPath, [join(HERE, 'scripts/bundle-web.mjs'), HERE, src], { stdio: 'pipe' });
    }
    execFileSync(process.execPath, [join(HERE, 'scripts/build-web.mjs'), src, build], { stdio: 'pipe' });
    // Scripts that must be in the cache before going offline.
    const probes = BUNDLE ? shellList(readFileSync(join(build, 'sw.js'), 'utf8')).filter(u => /\.m?js$/.test(u))
        : ['call-preview.js', 'browser-dm-file-policy.mjs', 'device-capture.js'];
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
    await page.waitForFunction(async list => {
        const registration = await navigator.serviceWorker.getRegistration();
        if (!navigator.serviceWorker.controller || registration?.installing || registration?.waiting) return false;
        const cache = await caches.open((await caches.keys()).find(name => name.startsWith('proxion-shell-')));
        for (const url of list) if (!await cache.match(new URL(url, location.href).href)) return false;
        return true;
    }, { timeout: 20000, polling: 200 }, probes);
    const before = await page.evaluate(() => performance.timeOrigin);
    await page.setOfflineMode(true);
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(booted, { timeout: 15000, polling: 200 });
    assert(await page.evaluate(previous => performance.timeOrigin !== previous && !!navigator.serviceWorker.controller, before));
    // The bundle has no separate source modules to import.
    if (!BUNDLE) {
        assert.equal(await page.evaluate(async () => typeof (await import('./call-preview.js')).createCallPreview), 'function');
        assert.equal(await page.evaluate(async () => typeof (await import('./device-capture.js')).capturePreferredMedia), 'function');
        assert.equal(await page.evaluate(async () => (await import('./browser-dm-file-policy.mjs')).browserDmFileMode(document)), 'direct');
        assert.equal(await page.evaluate(async () => (await import('./i18n.js')).getLocale()), 'en');
    }
    assert.equal(await page.evaluate(() => document.documentElement.lang), 'en');
    // Only English is precached; a second locale is cached once the page runs in it.
    const cachedLocales = () => page.evaluate(async () => {
        const cache = await caches.open((await caches.keys()).find(name => name.startsWith('proxion-shell-')));
        return (await cache.keys()).map(r => new URL(r.url).pathname).filter(p => p.includes('/locales/')).sort();
    });
    assert.deepEqual(await cachedLocales(), ['/locales/en.json']);
    await page.setOfflineMode(false);
    await page.evaluate(() => localStorage.setItem('proxion_locale', 'de'));
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(booted, { timeout: 15000, polling: 200 });
    await page.waitForFunction(async () => {
        const cache = await caches.open((await caches.keys()).find(name => name.startsWith('proxion-shell-')));
        return !!(await cache.match(new URL('locales/de.json', location.href).href));
    }, { timeout: 20000, polling: 200 });
    assert.deepEqual(await cachedLocales(), ['/locales/de.json', '/locales/en.json']);
    await page.setOfflineMode(true);
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(booted, { timeout: 15000, polling: 200 });
    assert.equal(await page.evaluate(() => document.documentElement.lang), 'de');
    const german = BUNDLE
        ? await page.evaluate(() => [document.getElementById('app-lock-title').textContent, document.querySelector('label[for="app-lock-passphrase"]').textContent])
        : await page.evaluate(async () => { const i = await import('./i18n.js'); return [i.t('applock.screenTitle'), i.t('applock.passphraseLabel')]; });
    assert(german.every(text => text && !/^applock\./.test(text)));
    assert.notEqual(german[0], 'Proxion is locked');
    assert.deepEqual(errors, []);
    console.log(BUNDLE ? 'SMOKE PASSED: production bundle boots offline in en and de with production CSP and HTTP cache disabled'
        : 'SMOKE PASSED: real static app and extracted capture modules boot offline in en and de with production CSP and HTTP cache disabled');
} finally {
    await browser?.close();
    if (server) await new Promise(resolveClosed => server.close(resolveClosed));
    rmSync(work, { recursive: true, force: true });
}
