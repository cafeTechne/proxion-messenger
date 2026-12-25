// bench-pq.mjs: post-quantum operation times in a real browser. For each
// operation: noble on the page thread (the fallback, and what the app did
// before pq-wasm.js), the same call through pq-wasm.js (the wasm Worker, round
// trip included), and the Worker engine run on the page thread. At 4x CPU
// throttling DevTools slows only the page thread, not Workers, so the
// throttled engine-on-page column stands in for the Worker on a slow device.
// "page busy" is how long the page thread is blocked per call.
//
//   PROXION_CHROME=/path/to/chrome node scripts/bench-pq.mjs
import { existsSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import { smokeGateway } from './gw-harness.mjs';

const CHROME = [process.env.PROXION_CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium'].find(p => p && existsSync(p));
if (!CHROME) { console.error('No Chrome found; set PROXION_CHROME.'); process.exit(2); }
const RUNS = Number(process.env.RUNS || 40);

const gw = await smokeGateway();
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, acceptInsecureCerts: true, args: ['--no-sandbox'] });
try {
    const page = await browser.newPage();
    // The page CSP refuses WebAssembly; lift it so the engine can also be timed
    // on the (throttled) page thread. The Worker gets its own CSP either way.
    await page.setBypassCSP(true);
    await page.goto(gw.url + 'health', { waitUntil: 'load' });
    const cdp = await page.createCDPSession();
    for (const rate of [1, 4]) {
        await cdp.send('Emulation.setCPUThrottlingRate', { rate });
        const rows = await page.evaluate(async (runs) => {
            const sign = await import('/pq-sign.js'), kem = await import('/pq-kem.js'), pq = await import('/pq-wasm.js');
            const noble = await import('/pq.bundle.js'), { createPqEngine } = await import('/pq-worker.js');
            const engine = await createPqEngine(await (await fetch('/pq.wasm')).arrayBuffer(), { p384: noble.p384 });
            const backend = await pq.pqBackend();
            const r = n => crypto.getRandomValues(new Uint8Array(n));
            const ctx = 'proxion-dm-envelope-v1', msg = r(900);
            const dseed = new Uint8Array(32).fill(7), kseed = new Uint8Array(32).fill(8);
            const ref = sign.mldsa87KeyPair(dseed), sig = sign.mldsa87Sign(ref.secretKey, msg, ctx);
            const kp = kem.kem1024KeyPair(kseed.slice()), ct = kem.kem1024Encapsulate(kp.publicKey).cipherText;
            const signer = await pq.loadSigner(dseed), kemKey = await pq.loadKem(kseed);
            const eh = await engine.run('dsa.load', { seed: dseed.slice() }), ek = await engine.run('kem.load', { seed: kseed.slice() });
            // Different messages: ML-DSA signing time depends on the rejection loop.
            const msgs = Array.from({ length: runs }, (_, i) => { const m = msg.slice(); m[0] = i; m[1] = i >> 8; return m; });
            const ops = {
                'ML-DSA-87 sign': [i => sign.mldsa87Sign(ref.secretKey, msgs[i], ctx), i => signer.sign(msgs[i], ctx), i => engine.run('dsa.sign', { handle: eh.handle, message: msgs[i], ctx })],
                'ML-DSA-87 verify': [() => sign.mldsa87Verify(ref.publicKey, msg, sig, ctx), () => pq.pqVerify(ref.publicKey, msg, sig, ctx), () => engine.run('dsa.verify', { publicKey: ref.publicKey, message: msg, signature: sig, ctx })],
                'ML-DSA-87 keygen': [() => sign.mldsa87KeyPair(r(32)), async () => (await pq.loadSigner(r(32))).release(), () => engine.run('dsa.keygen', { seed: r(32) })],
                'KEM keygen': [() => kem.kem1024KeyPair(r(32)), () => pq.kemKeyPair(r(32)), () => engine.run('kem.keygen', { seed: r(32) })],
                'KEM encaps': [() => kem.kem1024Encapsulate(kp.publicKey), () => pq.kemEncapsulate(kp.publicKey), () => engine.run('kem.encaps', { publicKey: kp.publicKey })],
                'KEM decaps (identity key)': [() => kem.kem1024Decapsulate(ct, kseed), () => kemKey.decapsulate(ct), () => engine.run('kem.decaps', { handle: ek.handle, cipherText: ct })],
                'KEM decaps (ratchet seed)': [() => kem.kem1024Decapsulate(ct, kseed), () => pq.kemDecapsulate(ct, kseed), () => engine.run('kem.decaps', { seed: kseed.slice(), cipherText: ct })],
            };
            const median = xs => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)];
            const out = [];
            for (const [name, fns] of Object.entries(ops)) {
                const cols = [];
                for (const fn of fns) {
                    for (let i = 0; i < 3; i++) await fn(i);
                    const total = [], busy = [];
                    for (let i = 0; i < runs; i++) {
                        const t0 = performance.now();
                        const p = fn(i);
                        const t1 = performance.now();
                        await p;
                        total.push(performance.now() - t0); busy.push(t1 - t0);
                    }
                    cols.push({ total: median(total), busy: median(busy) });
                }
                out.push({ name, cols });
            }
            return { backend, ec: engine.ec, out };
        }, RUNS);
        console.log(`\ncpu x${rate} (pq-wasm backend: ${rows.backend}, P-384: ${rows.ec}); median ms over ${RUNS} runs`);
        console.log('operation'.padEnd(28) + 'noble on page'.padEnd(16) + 'Worker (busy)'.padEnd(22) + 'engine on page');
        for (const { name, cols: [a, b, c] } of rows.out) {
            console.log(name.padEnd(28) + a.total.toFixed(2).padEnd(16) + `${b.total.toFixed(2)} (${b.busy.toFixed(2)})`.padEnd(22) + c.total.toFixed(2));
        }
    }
} finally {
    await browser.close();
    await gw.stop();
}
