// check-webkit-pq.mjs: the PQ Worker (pq-worker.js, pq.wasm) in WebKitGTK,
// the engine the Linux desktop app runs in. Two ways of serving it:
//
//   tauri    the page under the desktop app's CSP (tauri.conf.json), every
//            other file with no CSP, as Tauri's asset protocol serves them
//   gateway  everything through a real gateway, which gives the Worker script
//            its own CSP with 'wasm-unsafe-eval' and the page none of it
//
// In each: the Worker starts and passes its self-test, pq-wasm.js picks it,
// signing, verification, encapsulation and decapsulation give noble's bytes,
// a lock and unlock cycle ends the Worker and starts a fresh one, and
// WebAssembly on the page thread is refused.
//
// Needs python3 with PyGObject, GTK 3 and WebKit2GTK 4.1, and a display.
// Not in CI.
//
//   node scripts/check-webkit-pq.mjs [tauri|gateway ...]

import { createServer } from 'node:http';
import { get } from 'node:https';
import { readFileSync, existsSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, spawn } from 'node:child_process';
import { smokeGateway } from './gw-harness.mjs';

const WEB = resolve(fileURLToPath(new URL('..', import.meta.url)));
const TAURI_CONF = join(WEB, '..', 'tauri-app', 'src-tauri', 'tauri.conf.json');
const TAURI_CSP = JSON.parse(readFileSync(TAURI_CONF, 'utf8')).app.security.csp;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json' };
const PYTHON = process.env.PROXION_GI_PYTHON || '/usr/bin/python3';

const PAGE = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>pq check</title>
<script type="module" src="/__check/check.js"></script></head><body></body></html>`;

// Runs in the page, under its CSP: no inline script, no eval.
const CHECK = `
const out = { userAgent: navigator.userAgent };
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const fill = (n, v) => Uint8Array.from({ length: n }, (_, i) => (i * 29 + v) & 0xff);
const median = xs => xs.sort((a, b) => a - b)[xs.length >> 1];
async function time(fn, runs = 15) { const t = []; for (let i = 0; i < runs; i++) { const s = performance.now(); await fn(); t.push(performance.now() - s); } return +median(t).toFixed(2); }
try {
    const pq = await import('/pq-wasm.js'), sign = await import('/pq-sign.js'), kem = await import('/pq-kem.js');
    const wasm = new Uint8Array(await (await fetch('/pq.wasm')).arrayBuffer());
    try { await WebAssembly.instantiate(wasm, {}); out.pageWasm = 'allowed'; } catch (e) { out.pageWasm = 'refused (' + e.name + ')'; }

    // The Worker's own answer to init: its self-test result, or why it failed.
    const w = new Worker('/pq-worker.js', { type: 'module' });
    out.workerInit = await new Promise(res => {
        const t = setTimeout(() => res({ ok: false, error: 'timeout' }), 30000);
        w.onmessage = e => { clearTimeout(t); res(e.data); };
        w.onerror = e => { clearTimeout(t); e.preventDefault(); res({ ok: false, error: 'worker error: ' + (e.message || '') }); };
        w.postMessage({ id: 1, op: 'init', args: {} });
    });
    w.terminate();
    out.backend = await pq.pqBackend();

    const ctx = 'proxion-dm-envelope-v1', msg = fill(900, 1), dseed = fill(32, 2), kseed = fill(32, 3), eseed = fill(80, 4);
    const ref = sign.mldsa87KeyPair(dseed.slice());
    const signer = await pq.loadSigner(dseed);
    const sig = await signer.sign(msg, ctx);
    out.sign = same(signer.publicKey, ref.publicKey) && same(sig, sign.mldsa87Sign(ref.secretKey, msg, ctx));
    out.verify = await pq.pqVerify(ref.publicKey, msg, sig, ctx) && !await pq.pqVerify(ref.publicKey, msg, sig, 'proxion-other-v1');
    const kp = await pq.kemKeyPair(kseed.slice());
    out.kemKeygen = same(kp.publicKey, kem.kem1024KeyPair(kseed.slice()).publicKey);
    const a = await pq.kemEncapsulate(kp.publicKey, eseed), b = kem.kem1024Encapsulate(kp.publicKey, eseed);
    out.encaps = same(a.cipherText, b.cipherText) && same(a.sharedSecret, b.sharedSecret);
    const fresh = await pq.kemEncapsulate(kp.publicKey), key = await pq.loadKem(kseed.slice());
    out.decaps = same(await key.decapsulate(fresh.cipherText), fresh.sharedSecret)
        && same(await pq.kemDecapsulate(fresh.cipherText, kseed.slice()), fresh.sharedSecret)
        && same(kem.kem1024Decapsulate(fresh.cipherText, kseed.slice()), fresh.sharedSecret);
    out.ms = {
        sign: await time(() => signer.sign(msg, ctx)),
        verify: await time(() => pq.pqVerify(ref.publicKey, msg, sig, ctx)),
        encaps: await time(() => pq.kemEncapsulate(kp.publicKey)),
        decapsIdentity: await time(() => key.decapsulate(fresh.cipherText)),
        decapsSeed: await time(() => pq.kemDecapsulate(fresh.cipherText, kseed.slice())),
    };

    await pq.lockPq();
    out.lockedOldHandle = await signer.sign(msg, ctx).then(() => 'signed', e => 'refused: ' + e.message);
    out.lockedLoad = await pq.loadSigner(dseed.slice()).then(() => 'loaded', e => 'refused: ' + e.message);
    pq.unlockPq();
    const again = await pq.loadSigner(dseed.slice());
    out.afterUnlock = same(await again.sign(msg, ctx), sig) && await pq.pqBackend() === 'wasm';
} catch (e) { out.error = String(e && (e.stack || e.message) || e); }
document.title = 'RESULT ' + JSON.stringify(out);
`;

// The WebKitGTK side: one window, load the page, print the title it reports.
const RUNNER = `
import sys, gi
gi.require_version('Gtk', '3.0'); gi.require_version('WebKit2', '4.1')
from gi.repository import Gtk, WebKit2, GLib
win = Gtk.Window(); view = WebKit2.WebView(); win.add(view)
print('WEBKIT', WebKit2.get_major_version(), WebKit2.get_minor_version(), WebKit2.get_micro_version(), flush=True)
def title(v, _):
    t = v.get_title() or ''
    if t.startswith('RESULT '): print(t, flush=True); Gtk.main_quit()
view.connect('notify::title', title)
GLib.timeout_add_seconds(90, lambda: (print('RESULT {"error":"timeout"}', flush=True), Gtk.main_quit()))
view.load_uri(sys.argv[1])
win.show_all(); Gtk.main()
`;

function staticFile(res, path, headers = {}) {
    const file = resolve(WEB, '.' + path);
    if (!file.startsWith(WEB + sep) || !existsSync(file)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store', ...headers });
    res.end(readFileSync(file));
}

// The test gateway's certificate is self-signed.
const gwGet = url => new Promise((res, rej) => {
    get(url, { rejectUnauthorized: false }, r => {
        const chunks = [];
        r.on('data', c => chunks.push(c));
        r.on('end', () => res({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks) }));
    }).on('error', rej);
});

async function serve(mode) {
    let gw = null, pageCsp = TAURI_CSP;
    if (mode === 'gateway') {
        gw = await smokeGateway();
        pageCsp = (await gwGet(gw.url + 'index.html')).headers['content-security-policy'];
    }
    const server = createServer(async (req, res) => {
        const path = new URL(req.url, 'http://x').pathname;
        if (path === '/__check/index.html') { res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': pageCsp, 'Cache-Control': 'no-store' }); res.end(PAGE); return; }
        if (path === '/__check/check.js') { res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' }); res.end(CHECK); return; }
        if (!gw) { staticFile(res, path); return; }
        // The gateway's own response, headers and all.
        const up = await gwGet(gw.url + path.slice(1));
        const headers = { ...up.headers };
        for (const k of ['content-length', 'transfer-encoding', 'connection', 'strict-transport-security']) delete headers[k];
        res.writeHead(up.status, headers);
        res.end(up.body);
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${server.address().port}/__check/index.html`, gw, server, pageCsp };
}

async function check(mode) {
    const { url, gw, server, pageCsp } = await serve(mode);
    try {
        const workerCsp = gw ? (await gwGet(gw.url + 'pq-worker.js')).headers['content-security-policy'] : null;
        const child = spawn(PYTHON, ['-c', RUNNER, url], { stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', d => { stdout += d; });
        child.stderr.on('data', d => { stderr += d; });
        await new Promise(r => child.on('exit', r));
        const version = (stdout.match(/^WEBKIT (.+)$/m) || [])[1]?.replace(/ /g, '.');
        const line = (stdout.match(/^RESULT (.+)$/m) || [])[1];
        if (!line) throw Error(`no result from WebKitGTK: ${stderr.trim().split('\n').slice(-5).join(' | ')}`);
        const r = JSON.parse(line);
        const problems = [];
        if (r.error) problems.push(r.error);
        if (!String(r.pageWasm).startsWith('refused')) problems.push('page-thread WebAssembly was ' + r.pageWasm);
        if (!r.workerInit?.ok) problems.push('Worker init: ' + (r.workerInit?.error || 'failed'));
        if (r.backend !== 'wasm') problems.push('pq-wasm.js backend ' + r.backend);
        for (const k of ['sign', 'verify', 'kemKeygen', 'encaps', 'decaps', 'afterUnlock']) if (r[k] !== true) problems.push(k + ' differs or failed');
        if (!String(r.lockedOldHandle).startsWith('refused') || !String(r.lockedLoad).startsWith('refused')) problems.push('a PQ key worked while locked');
        console.log(`${mode}: WebKitGTK ${version}`);
        console.log(`  page CSP:   ${pageCsp}`);
        console.log(`  worker CSP: ${workerCsp ?? '(none)'}`);
        console.log(`  page-thread wasm ${r.pageWasm}; Worker self-test ${r.workerInit?.ok ? 'passed, P-384 ECDH by ' + r.workerInit.result?.ec : 'FAILED'}; backend ${r.backend}`);
        if (r.ms) console.log(`  median ms via the Worker: ${Object.entries(r.ms).map(([k, v]) => `${k} ${v}`).join(', ')}`);
        console.log(problems.length ? `  FAIL: ${problems.join('; ')}` : '  ok: sign, verify, encaps, decaps match noble; locked keys are refused, unlock loads them into a fresh Worker');
        return problems.length === 0;
    } finally {
        server.close();
        await gw?.stop();
    }
}

const probe = spawnSync(PYTHON, ['-c', "import gi; gi.require_version('Gtk','3.0'); gi.require_version('WebKit2','4.1'); from gi.repository import WebKit2"], { encoding: 'utf8' });
if (probe.status !== 0) { console.error(`No WebKit2GTK 4.1 bindings for ${PYTHON}: ${probe.stderr.trim().split('\n').pop()}`); process.exit(2); }
const modes = process.argv.slice(2).length ? process.argv.slice(2) : ['tauri', 'gateway'];
let ok = true;
for (const mode of modes) {
    if (!['tauri', 'gateway'].includes(mode)) { console.error('unknown mode ' + mode); process.exit(2); }
    try { ok = await check(mode) && ok; } catch (e) { console.log(`${mode}: FAIL ${e.message}`); ok = false; }
}
process.exit(ok ? 0 : 1);
