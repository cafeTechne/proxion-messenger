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

    // Flows through the app's own modules, once with noble on the page (as
    // before pq-wasm.js) and once with the Worker. Fresh page per backend.
    const flows = {};
    for (const backend of ['js', 'wasm']) {
        const p = await browser.newPage();
        await p.goto(gw.url + 'health', { waitUntil: 'load' });
        const cdpFlow = await p.createCDPSession();
        flows[backend] = {};
        for (const rate of [1, 4]) {
            await cdpFlow.send('Emulation.setCPUThrottlingRate', { rate });
            flows[backend][rate] = await p.evaluate(async (backend, runs) => {
                const pq = await import('/pq-wasm.js');
                if (backend === 'js') pq._configurePqForTesting({ worker: () => { throw Error('benchmarking noble'); } });
                const got = await pq.pqBackend();
                if (got !== backend) throw Error('backend ' + got);
                const dmsig = await import('/dmsig.js'), cert = await import('/device-cert.js'), room = await import('/room-e2e.js');
                const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
                const b58 = (bytes) => { let n = 0n; for (const b of bytes) n = n * 256n + BigInt(b); let out = ''; while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; } for (const b of bytes) { if (b) break; out = '1' + out; } return out; };
                const ed = async () => { const k = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']); const pub = new Uint8Array(await crypto.subtle.exportKey('raw', k.publicKey)); return { k, did: 'did:key:z' + b58(new Uint8Array([0xed, 0x01, ...pub])) }; };
                const b64u = (b) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
                const alice = await ed(), device = await ed();
                const signer = await pq.loadSigner(crypto.getRandomValues(new Uint8Array(32)));
                const pqPub = b64u(signer.publicKey);
                const pqSign = async (bytes, ctx = 'proxion-dm-envelope-v1') => b64u(await signer.sign(bytes, ctx));
                const members = await Promise.all(Array.from({ length: 5 }, () => pq.kemKeyPair()));
                const me = await pq.loadKem(members[0].secretKey);
                const median = xs => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)];
                const time = async (fn) => { for (let i = 0; i < 2; i++) await fn(i); const xs = []; for (let i = 0; i < runs; i++) { const t = performance.now(); await fn(i); xs.push(performance.now() - t); } return median(xs); };
                return {
                    // Send: Ed25519 + ML-DSA-87 over the canonical envelope. Receive: both verified.
                    'DM send + receive (sign, verify)': await time(async (i) => {
                        const env = { type: 'dm', from_webid: 'https://alice.example/profile/card#me', to: 'https://bob.example/profile/card#me', text: 'hello ' + i, id: 'm' + i, ts: 1700000000000 + i };
                        const signed = { ...env, ...await dmsig.signDm(env, alice.k.privateKey, alice.did, { pqSign: (b) => pqSign(b) }) };
                        if (!await dmsig.verifyDmSig(signed)) throw Error('Ed25519');
                        if (!await dmsig.verifyEnvelopePqSig(signed, pqPub, (pub, bytes, sig) => pq.pqVerify(pub, bytes, sig, 'proxion-dm-envelope-v1'))) throw Error('ML-DSA');
                    }),
                    // A PQ ratchet step: encapsulate on send, decapsulate (ratchet seed) on receive.
                    'DM PQ ratchet step (encaps, decaps)': await time(async () => {
                        const { cipherText, sharedSecret } = await pq.kemEncapsulate(members[1].publicKey);
                        const ss = await pq.kemDecapsulate(cipherText, members[1].secretKey);
                        if (ss[0] !== sharedSecret[0]) throw Error('KEM');
                    }),
                    // Device link: the account issues and the device verifies a PQ-signed cert.
                    'device link (issue, verify cert)': await time(async () => {
                        const c = await cert.issueDeviceCert(alice.k.privateKey, alice.did, device.did, { pqSign: (b, ctx) => pqSign(b, ctx), pqPub });
                        if (await cert.verifyDeviceCert(c, { requirePq: true }) !== alice.did) throw Error('cert');
                    }),
                    // Room epoch key to 5 member devices, opened by one.
                    'room key to 5 devices (wrap x5, unwrap)': await time(async (i) => {
                        const key = room.createRoomEpochKey();
                        const wraps = [];
                        for (const [n, m] of members.entries()) wraps.push(await room.wrapRoomKey({ roomId: 'r', epoch: i, key, device: 'd' + n, xwingPub: m.publicKey }));
                        const back = await room.unwrapRoomKey(wraps[0], { roomId: 'r', epoch: i, device: 'd0', decapsulate: ct => me.decapsulate(ct) });
                        if (!back || back[0] !== key[0]) throw Error('room');
                    }),
                };
            }, backend, Math.max(10, Math.floor(RUNS / 2)));
        }
        await p.close();
    }
    for (const rate of [1, 4]) {
        console.log(`\nflows at cpu x${rate}: median ms (noble on page -> wasm Worker)`);
        for (const name of Object.keys(flows.js[rate])) {
            console.log(name.padEnd(42) + `${flows.js[rate][name].toFixed(1)} -> ${flows.wasm[rate][name].toFixed(1)}`);
        }
    }
} finally {
    await browser.close();
    await gw.stop();
}
