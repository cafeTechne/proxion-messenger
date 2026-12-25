// Boot benchmark for the static web app, printed as JSON.
//
//   PROXION_CHROME=/path/to/chrome node scripts/bench-boot.mjs [--runs N] [--cpu 4] [--rtt 50] [--mbit 20] [--bundle]
//
// Builds the web app (with --bundle, from the esbuild bundle of
// scripts/bundle-web.mjs), serves it with no-store headers, and measures under CPU
// throttling and network emulation (CDP):
//   setupInteractiveMs  cold load of a fresh profile until the App Lock setup
//                       passphrase input is visible and focused
//   setupMs             typing a passphrase and creating the lock until the app boots
//   lockColdMs          reload with the service worker bypassed and the HTTP
//                       cache off, until the lock passphrase input is focused
//   lockWarmMs          reload through the service worker, same measure
//   unlockMs            submit the passphrase until the app boots
//   lockWarmReadyMs     as lockColdReadyMs, through the service worker
//   lockColdReadyMs     cold reload, passphrase typed and submitted as soon as
//                       the input is focused, until the app boots (from navigation)
//   requests / bytes    page request count and encoded bytes of the cold load
//   installRequests / installBytes  all server traffic until the service worker
//                       has installed (page plus precache, uncompressed)
// Medians over --runs runs are reported next to the raw runs.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const arg = (name, fallback) => {
    const i = process.argv.indexOf('--' + name);
    return i > 0 ? Number(process.argv[i + 1]) : fallback;
};
const BUNDLE = process.argv.includes('--bundle');
const RUNS = arg('runs', 3), CPU = arg('cpu', 4), RTT = arg('rtt', 50), MBIT = arg('mbit', 20);
const PASS = 'proxion-bench-passphrase';
const chrome = [process.env.PROXION_CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium'].find(p => p && existsSync(p));
if (!chrome) { console.error('Set PROXION_CHROME to a browser executable.'); process.exit(2); }

const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.jsonld': 'application/ld+json',
    '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const served = { requests: 0, bytes: 0 };
const median = list => { const s = [...list].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const round = n => Math.round(n);

// Records performance.now() the first time the input is displayed and focused.
const WATCH = ids => `(() => {
  const ids = ${JSON.stringify(ids)};
  window.__benchReady = null;
  const tick = () => {
    const a = document.activeElement;
    if (a && ids.includes(a.id) && a.offsetParent !== null) { window.__benchReady = performance.now(); return; }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
})()`;

async function throttle(page) {
    const cdp = await page.createCDPSession();
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: RTT, downloadThroughput: MBIT * 125000, uploadThroughput: MBIT * 125000 });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });
    return cdp;
}

async function oneRun(browser, origin) {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    const out = {};
    const served0 = { ...served };
    const cdp = await throttle(page);
    let requests = 0, bytes = 0;
    cdp.on('Network.requestWillBeSent', () => { requests++; });
    cdp.on('Network.loadingFinished', e => { bytes += e.encodedDataLength || 0; });
    await page.evaluateOnNewDocument(WATCH(['app-lock-setup-passphrase', 'app-lock-passphrase']));
    const ready = async (timeout = 60000) => {
        await page.waitForFunction(() => window.__benchReady !== null, { timeout, polling: 50 });
        return page.evaluate(() => window.__benchReady);
    };
    const booted = () => window.proxionTransport?.mode === 'web' && typeof window.proxionWebLogin === 'function';

    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    out.setupInteractiveMs = round(await ready());
    await page.waitForNetworkIdle?.({ idleTime: 500, timeout: 60000 }).catch(() => {});
    out.requests = requests;
    out.bytes = bytes;

    await page.type('#app-lock-setup-passphrase', PASS);
    await page.type('#app-lock-setup-confirm', PASS);
    let t0 = Date.now();
    await page.click('#app-lock-setup-submit');
    await page.waitForFunction(booted, { timeout: 90000, polling: 50 });
    out.setupMs = Date.now() - t0;
    await page.waitForFunction(async () => {
        const reg = await navigator.serviceWorker.getRegistration();
        return !!navigator.serviceWorker.controller && !reg?.installing && !reg?.waiting;
    }, { timeout: 60000, polling: 200 });

    // Everything the server sent until the worker is installed: the page's own
    // requests plus the worker's precache (uncompressed bytes).
    out.installRequests = served.requests - served0.requests;
    out.installBytes = served.bytes - served0.bytes;

    // Cold lock screen: the service worker is bypassed and the HTTP cache is off.
    await cdp.send('Network.setBypassServiceWorker', { bypass: true });
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    await page.reload({ waitUntil: 'domcontentloaded' });
    out.lockColdMs = round(await ready());
    await page.waitForNetworkIdle?.({ idleTime: 500, timeout: 60000 }).catch(() => {});

    // Same cold reload, but the passphrase goes in the moment the input is ready.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await ready();
    await page.type('#app-lock-passphrase', PASS);
    await page.click('#app-lock-submit');
    await page.waitForFunction(booted, { timeout: 90000, polling: 50 });
    out.lockColdReadyMs = round(await page.evaluate(() => performance.now()));
    await page.waitForNetworkIdle?.({ idleTime: 500, timeout: 60000 }).catch(() => {});

    await cdp.send('Network.setBypassServiceWorker', { bypass: false });
    await page.reload({ waitUntil: 'domcontentloaded' });
    out.lockWarmMs = round(await ready());
    await page.waitForNetworkIdle?.({ idleTime: 500, timeout: 60000 }).catch(() => {});

    await page.type('#app-lock-passphrase', PASS);
    t0 = Date.now();
    await page.click('#app-lock-submit');
    await page.waitForFunction(booted, { timeout: 90000, polling: 50 });
    out.unlockMs = Date.now() - t0;

    await page.reload({ waitUntil: 'domcontentloaded' });
    await ready();
    await page.type('#app-lock-passphrase', PASS);
    await page.click('#app-lock-submit');
    await page.waitForFunction(booted, { timeout: 90000, polling: 50 });
    out.lockWarmReadyMs = round(await page.evaluate(() => performance.now()));
    await context.close();
    return out;
}

const work = mkdtempSync(join(tmpdir(), 'proxion-bench-boot-'));
const build = join(work, 'site');
let browser, server;
try {
    let src = HERE;
    if (BUNDLE) {
        src = join(work, 'bundle');
        execFileSync(process.execPath, [join(HERE, 'scripts/bundle-web.mjs'), HERE, src], { stdio: 'pipe' });
    }
    execFileSync(process.execPath, [join(HERE, 'scripts/build-web.mjs'), src, build], { stdio: 'pipe' });
    server = createServer((request, response) => {
        const path = resolve(build, '.' + new URL(request.url, 'http://fixture/').pathname.replace(/\/$/, '/index.html'));
        if (!path.startsWith(build + sep) || !existsSync(path) || !statSync(path).isFile()) { response.writeHead(404).end(); return; }
        response.writeHead(200, { 'Content-Type': types[extname(path)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
        const body = readFileSync(path);
        served.requests++; served.bytes += body.length;
        response.end(body);
    });
    await new Promise((ok, bad) => { server.once('error', bad); server.listen(0, '127.0.0.2', ok); });
    const origin = `http://127.0.0.2:${server.address().port}/`;
    browser = await puppeteer.launch({ executablePath: chrome, headless: 'new', args: ['--no-sandbox', '--disable-gpu'] });
    const runs = [];
    for (let i = 0; i < RUNS; i++) runs.push(await oneRun(browser, origin));
    const summary = {};
    for (const key of Object.keys(runs[0])) summary[key] = median(runs.map(r => r[key]));
    console.log(JSON.stringify({ conditions: { cpuThrottle: CPU, rttMs: RTT, mbit: MBIT, runs: RUNS, bundle: BUNDLE }, median: summary, runs }, null, 2));
} finally {
    await browser?.close();
    if (server) await new Promise(r => server.close(r));
    rmSync(work, { recursive: true, force: true });
}
