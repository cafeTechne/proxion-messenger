// Desktop direct files (the default): Alice runs the desktop client (a real gateway with
// a pod on a throwaway CSS) with "Send files directly between devices" on; Bob runs
// the browser build signed in to his pod. Alice sends Bob a file; it must travel
// device to device (sealed post-quantum channel), arrive with the exact bytes,
// and never be written to either pod.
//
//   node web/smoke_desktop_direct_dm.mjs
// Needs Chrome (or PROXION_CHROME), python with the gateway installed, openssl and CSS.

import { existsSync, mkdtempSync } from 'fs';
import { spawn } from 'child_process';
import { tmpdir } from 'os';
import { resolve, join } from 'path';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';
import { startCss, provisionAccount, freePort } from './scripts/css-harness.mjs';
import { buildAndServeHttps, signIn } from './scripts/e2e-signin.mjs';

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)));
const REPO = resolve(HERE, '..');
const CHROME = [process.env.PROXION_CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(p => existsSync(p));
if (!CHROME) skipSmoke('No Chrome found; set PROXION_CHROME.');

let step = 'init';
const ok = m => console.log(`  ✓ ${m}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));
let browser = null, served = null, css = null, gw = null;

async function startGateway(cssUrl, acct) {
    const httpPort = await freePort(), wsPort = await freePort();
    const env = {
        ...process.env,
        PROXION_DATA_DIR: mkdtempSync(join(tmpdir(), 'proxion-desktop-direct-')), PROXION_HTTP_PORT: String(httpPort), PROXION_WS_PORT: String(wsPort),
        PROXION_HOST: '127.0.0.1', PROXION_PUBLIC_URL: '', PROXION_REQUIRE_AUTH: '0',
        PROXION_CSS_URL: cssUrl, PROXION_CSS_EMAIL: acct.email, PROXION_CSS_PASSWORD: acct.password,
        PROXION_ALLOW_PRIVATE_RELAY: '1', PROXION_WEB_DIR: HERE, PYTHONPATH: join(REPO, 'proxion-messenger-core', 'src'),
    };
    const p = spawn('python', ['scripts/run_test_gateway.py'], { cwd: REPO, env });
    let log = ''; p._log = () => log;
    p.stdout.on('data', d => { log += d; }); p.stderr.on('data', d => { log += d; });
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline && !/PROXION_GATEWAY_READY/.test(log)) {
        if (p.exitCode !== null) throw Error('gateway exited:\n' + log.slice(-800));
        await sleep(300);
    }
    gw = p;
    const url = `http://127.0.0.1:${httpPort}/`;
    for (let i = 0; i < 120; i++) {
        if (await fetch(url).then(r => r.ok).catch(() => false)) return { url };
        await sleep(500);
    }
    throw Error('gateway HTTP never came up:\n' + log.slice(-800));
}
const waitFor = (page, fn, arg, timeout = 60000) => page.waitForFunction(fn, { timeout, polling: 500 }, arg);

try {
    step = 'serve';
    served = await buildAndServeHttps(HERE, join(HERE, 'scripts', 'build-web.mjs'));
    if (!served) skipSmoke('could not build/serve over https.');
    step = 'css';
    css = await startCss({ allowSelfSignedClientId: true }).catch(() => null);
    if (!css) skipSmoke('no CSS pod available.');
    const stamp = Date.now();
    const alice = await provisionAccount(css.url, { email: `alice-${stamp}@test.example`, password: 'pw-12345678', label: 'alice' });
    const bob = await provisionAccount(css.url, { email: `bob-${stamp}@test.example`, password: 'pw-12345678', label: 'bob' });
    step = 'gateway';
    const A = await startGateway(css.url, alice);
    ok('Alice\'s desktop gateway is connected to her pod');

    browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox', '--ignore-certificate-errors'] });
    const pageA = await (await browser.createBrowserContext()).newPage();
    const pageB = await (await browser.createBrowserContext()).newPage();
    const errors = [], podWrites = [];
    pageA.on('pageerror', e => errors.push('A: ' + e.message));
    pageB.on('pageerror', e => errors.push('B: ' + e.message));
    pageB.on('request', r => { if (['PUT', 'POST', 'PATCH'].includes(r.method())) podWrites.push({ url: r.url(), body: r.postData() || '' }); });

    step = 'alice-open';
    await pageA.evaluateOnNewDocument(() => {
        try { localStorage.setItem('proxion_display_name', 'Alice'); localStorage.setItem('proxion_pod_setup_skipped', '1'); } catch { /**/ }
    });
    await pageA.goto(A.url, { waitUntil: 'load', timeout: 30000 });
    await pageA.evaluate(() => { const m = document.getElementById('onboarding-modal'); if (m) m.style.display = 'none'; });
    await waitFor(pageA, () => window.proxionCrossMode?.isReady() && !!window.proxionDesktopDirectFiles);
    let signer = null;
    for (let i = 0; i < 40 && signer?.direct_file_v !== 1; i++) {
        signer = await (await fetch(alice.storageRoot + 'proxion/identity/signer.json', { cache: 'no-store' })).json().catch(() => null);
        if (signer?.direct_file_v !== 1) await sleep(500);
    }
    if (signer?.direct_file_v !== 1 || signer?.direct_file_pq_v !== 1) throw Error('desktop signer does not advertise direct files: ' + JSON.stringify(signer));
    ok('With no setting changed, Alice\'s desktop advertises direct and post-quantum file transfer');

    step = 'bob-signin';
    await signIn(pageB, { appOrigin: served.origin, cssUrl: css.url, cookies: bob.cookies, name: 'Bob' });
    await waitFor(pageB, () => !!window.proxionDirectFiles?.ready());
    await pageB.evaluate(() => document.getElementById('add-peer-btn').click());
    await pageB.waitForSelector('#add-peer-input', { visible: true });
    await pageB.type('#add-peer-input', alice.webId);
    await pageB.click('#add-peer-submit-btn');
    await waitFor(pageB, w => !!document.getElementById('nav-' + w), alice.webId);
    ok('Bob signed in and added Alice');

    step = 'alice-adds-bob';
    await pageA.evaluate(() => document.getElementById('add-peer-btn').click());
    await pageA.waitForSelector('#add-peer-input', { visible: true });
    await pageA.type('#add-peer-input', bob.webId);
    await pageA.click('#add-peer-submit-btn');
    await waitFor(pageA, w => !!document.getElementById('nav-' + w), bob.webId);
    ok('Alice added Bob as a contact on her desktop');

    step = 'alice-sends';
    const bytes = Array.from({ length: 300000 }, (_, i) => (i * 37 + 11) & 255);
    const sent = await pageA.evaluate(async ({ peer, bytes }) => {
        const blob = new Blob([new Uint8Array(bytes)], { type: 'application/pdf' });
        return window.proxionDesktopDirectFiles.sendAttachment(peer, blob, { name: 'desktop-report.pdf', mime: 'application/pdf' });
    }, { peer: bob.webId, bytes });
    if (!sent?.ok) throw Error('desktop send refused: ' + JSON.stringify(sent));
    ok('Alice\'s desktop offered the file directly (no gateway custody)');

    step = 'bob-accepts';
    await waitFor(pageB, ({ peer, id }) => window.proxionDirectFiles.list(peer).some(item => item.offer.transferId === id), { peer: alice.webId, id: sent.transferId }, 90000);
    const accepted = await pageB.evaluate(id => window.proxionDirectFiles.action(id, 'accept'), sent.transferId);
    if (!accepted?.ok) throw Error('accept failed: ' + JSON.stringify(accepted));
    try {
        await waitFor(pageB, ({ peer, id }) => window.proxionDirectFiles.list(peer).some(item => item.offer.transferId === id && item.received), { peer: alice.webId, id: sent.transferId }, 120000);
    } catch (error) {
        const pick = ({ peer, id }, service) => (window[service]?.service || window[service]).list(peer).filter(i => i.offer.transferId === id)
            .map(i => ({ role: i.role, phase: i.phase, reason: i.reason, bytes: i.bytes, sessionId: i.sessionId, route: i.route }));
        const b = await pageB.evaluate(pick, { peer: alice.webId, id: sent.transferId }, 'proxionDirectFiles').catch(e => e.message);
        const a = await pageA.evaluate(pick, { peer: bob.webId, id: sent.transferId }, 'proxionDesktopDirectFiles').catch(e => e.message);
        throw Error(`transfer did not finish: bob=${JSON.stringify(b)} alice=${JSON.stringify(a)}`);
    }
    const got = await pageB.evaluate(async id => {
        const source = await window.proxionDirectFiles.readSource(id);
        return source ? Array.from(new Uint8Array(await source.blob.arrayBuffer())) : null;
    }, sent.transferId);
    if (!got || got.length !== bytes.length || got.some((b, i) => b !== bytes[i])) throw Error('received bytes differ');
    ok('Bob received the exact bytes directly from Alice\'s desktop');

    step = 'post-quantum';
    const keyDoc = await (await fetch(alice.storageRoot + 'proxion/identity/x25519-pub.json', { cache: 'no-store' })).json().catch(() => null);
    const signerDoc = await (await fetch(alice.storageRoot + 'proxion/identity/signer.json', { cache: 'no-store' })).json().catch(() => null);
    if (typeof keyDoc?.xwing_pub !== 'string' || typeof signerDoc?.pq_signer !== 'string') throw Error('desktop did not publish its post-quantum keys');
    const bobPq = await pageB.evaluate(async peer => (await import('./e2e.js')).ratchetSessionQuantumSafe(peer), alice.webId);
    const alicePq = await pageA.evaluate(async peer => (await import('./e2e.js')).ratchetSessionQuantumSafe(peer), bob.webId);
    if (!bobPq || !alicePq) throw Error(`DM session not post-quantum: bob=${bobPq} alice=${alicePq}`);
    ok('the desktop publishes X-Wing and ML-DSA keys and its DM session with the browser began with the post-quantum handshake');

    step = 'audit';
    const leaked = podWrites.filter(w => w.body.length > 100000);
    if (leaked.length) throw Error('a pod write carried file-sized content: ' + leaked.map(w => w.url).join(', '));
    if (errors.length) throw Error('page errors: ' + errors.join(' | '));
    ok('No pod write from Bob carried file content and no page errors');
    step = 'forget-finished';
    // Self-deleting metadata: once settled transfers are forgotten (age 0 here,
    // a day by default), neither side's direct-file database holds the name.
    // Read through the app's own layer: rows are sealed on disk.
    const dump = page => page.evaluate(async () => {
        const { directFileTransaction } = await import('./direct-file-db.js');
        const names = await new Promise((resolve, reject) => {
            const open = indexedDB.open('proxion-direct-files-v1');
            open.onerror = () => reject(open.error);
            open.onsuccess = () => { resolve([...open.result.objectStoreNames]); open.result.close(); };
        });
        const out = {};
        await directFileTransaction(indexedDB, names, 'readonly', stores => {
            for (const name of names) { const r = stores[name].getAll(); r.onsuccess = () => { out[name] = r.result.map(row => JSON.stringify(row, (k, v) => v instanceof Blob ? '[blob]' : v)); }; }
        });
        return out;
    });
    const holds = rows => Object.entries(rows).filter(([, list]) => list.some(text => text.includes('desktop-report.pdf'))).map(([name]) => name);
    if (!holds(await dump(pageB)).length) throw Error('the finished transfer was not recorded before forgetting');
    for (const [page, peer] of [[pageA, bob.webId], [pageB, alice.webId]]) {
        let forgot = null;
        for (let i = 0; i < 20 && !(forgot?.ok && forgot.forgotten >= 1); i++) {
            forgot = await page.evaluate(() => window.proxionForgetTransfers(0));
            if (!(forgot?.ok && forgot.forgotten >= 1)) await sleep(500);
        }
        if (!forgot?.ok || forgot.forgotten < 1) throw Error('forget did not run: ' + JSON.stringify(forgot));
        const left = holds(await dump(page));
        if (left.length) throw Error('file name still stored in ' + left.join(', '));
        const listed = await page.evaluate(p => (window.proxionDirectFiles || window.proxionDesktopDirectFiles.service).list(p).length, peer);
        if (listed) throw Error('a forgotten transfer is still listed');
    }
    ok('After forgetting finished transfers, neither device\'s direct-file store keeps the file name');
    console.log('DESKTOP DIRECT DM SMOKE PASSED');
} catch (error) {
    console.error(`  ✗ [${step}]`, error?.message || error);
    if (gw) console.error(gw._log().slice(-1500));
    process.exitCode = 1;
} finally {
    try { await browser?.close(); } catch { /**/ }
    try { served?.server.close(); } catch { /**/ }
    try { gw?.kill(); } catch { /**/ }
    try { css?.stop(); } catch { /**/ }
}
