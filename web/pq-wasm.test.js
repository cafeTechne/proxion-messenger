// pq.wasm (crates/proxion-pq-wasm) and pq-worker.js against the NIST ACVP
// vectors, noble, and the shared vectors the native core (aws-lc) and the
// gateway reproduce; plus the Worker protocol and the noble fallback in
// pq-wasm.js.
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as noble from './pq.bundle.js';
import { createPqEngine, p384Pkcs8, SIZES } from './pq-worker.js';
import * as pq from './pq-wasm.js';
import { hashLine } from './scripts/build-pq-wasm.mjs';
import { kem1024KeyPair, kem1024Encapsulate } from './pq-kem.js';
import { mldsa87KeyPair, mldsa87Sign } from './pq-sign.js';

const file = (p) => fileURLToPath(new URL(p, import.meta.url));
const WASM = readFileSync(file('./pq.wasm'));
const json = (p) => JSON.parse(readFileSync(file(p), 'utf8'));
const KEM = json('./test-vectors/pq-kem.json');
const DSA = json('./test-vectors/pq-dsa.json');
const SHARED = json('../proxion-messenger-core/tests/vectors/relay_envelope.json');
const hex = (s) => Uint8Array.from((s.match(/../g) || []).map(b => parseInt(b, 16)));
const toHex = (b) => Buffer.from(b).toString('hex');
const b64u = (s) => new Uint8Array(Buffer.from(s, 'base64url'));
const fill = (n, v) => Uint8Array.from({ length: n }, (_, i) => (i * 13 + v) & 0xff);
const CONTEXTS = ['proxion-device-cert-v1', 'proxion-dm-envelope-v1', 'proxion-room-keys-v1'];

let engine, plainEngine, x;
beforeAll(async () => {
    engine = await createPqEngine(WASM, { p384: noble.p384 });
    // The same module with noble doing the curve half (no WebCrypto ECDH).
    plainEngine = await createPqEngine(WASM, { p384: noble.p384, subtle: null });
    x = engine._exports;
});
const run = (op, args, e = engine) => e.run(op, args);

// The raw C ABI on one call's buffers.
function raw(fn) {
    const bufs = [];
    const put = (b) => { const p = x.alloc_buf(b.length); new Uint8Array(x.memory.buffer, p, b.length).set(b); bufs.push([p, b.length]); return p; };
    const out = (n) => { const p = x.alloc_buf(n); bufs.push([p, n]); return p; };
    const read = (p, n) => new Uint8Array(x.memory.buffer, p, n).slice();
    try { return fn({ put, out, read }); } finally { for (const [p, n] of bufs) x.free_buf(p, n); }
}

describe('pq.wasm', () => {
    it('matches its committed sha256 (CI rebuilds it from source and compares)', () => {
        expect(readFileSync(file('./pq.wasm.sha256'), 'utf8')).toBe(hashLine(WASM));
    });

    it('imports nothing and exports only memory and the ABI', () => {
        const mod = new WebAssembly.Module(WASM);
        expect(WebAssembly.Module.imports(mod)).toEqual([]);
        expect(WebAssembly.Module.exports(mod).map(e => e.name).sort()).toEqual([
            'alloc_buf', 'free_buf', 'hybrid_combine_ss', 'hybrid_decaps', 'hybrid_expand', 'key_free', 'memory',
            'mldsa87_keygen', 'mldsa87_load', 'mldsa87_public', 'mldsa87_sign', 'mldsa87_verify', 'mldsa87_vk_load',
            'mlkem1024_decaps', 'mlkem1024_encaps', 'mlkem1024_keygen', 'p384_public_point',
        ]);
    });
});

describe('ML-KEM-1024 in wasm against NIST ACVP vectors (FIPS 203)', () => {
    it('derives the published encapsulation keys from d || z', () => {
        expect(KEM.ml_kem1024_keygen.length).toBeGreaterThan(0);
        for (const t of KEM.ml_kem1024_keygen) {
            const ek = raw(io => { const o = io.out(1568); expect(x.mlkem1024_keygen(io.put(new Uint8Array([...hex(t.d), ...hex(t.z)])), o)).toBe(0); return io.read(o, 1568); });
            expect(toHex(ek), `tcId ${t.tcId}`).toBe(t.ek);
        }
    });

    it('encapsulates to the published ciphertext and key', () => {
        for (const t of KEM.ml_kem1024_encapsulation) {
            const [c, k] = raw(io => {
                const ct = io.out(1568), ss = io.out(32);
                expect(x.mlkem1024_encaps(io.put(hex(t.ek)), io.put(hex(t.m)), ct, ss)).toBe(0);
                return [io.read(ct, 1568), io.read(ss, 32)];
            });
            expect(toHex(c), `tcId ${t.tcId}`).toBe(t.c);
            expect(toHex(k), `tcId ${t.tcId}`).toBe(t.k);
        }
    });

    it('decapsulates like noble, including the implicit-rejection key for a modified ciphertext', () => {
        for (let i = 0; i < 6; i++) {
            const seed = fill(64, i), ref = noble.ml_kem1024.keygen(seed);
            const { cipherText } = noble.ml_kem1024.encapsulate(ref.publicKey, fill(32, 40 + i));
            const bad = cipherText.slice(); bad[i * 100] ^= 1;
            for (const ct of [cipherText, bad]) {
                const ss = raw(io => { const o = io.out(32); expect(x.mlkem1024_decaps(io.put(seed), io.put(ct), o)).toBe(0); return io.read(o, 32); });
                expect(toHex(ss)).toBe(toHex(noble.ml_kem1024.decapsulate(ct, ref.secretKey)));
            }
        }
    });

    it('refuses an encapsulation key that fails the modulus check, and zeroes its outputs', () => {
        const ek = hex(KEM.ml_kem1024_encapsulation[0].ek); ek[0] = 0xff; ek[1] = 0xff;
        raw(io => {
            const ct = io.put(new Uint8Array(1568).fill(0xaa)), ss = io.put(new Uint8Array(32).fill(0xbb));
            expect(x.mlkem1024_encaps(io.put(ek), io.put(fill(32, 1)), ct, ss)).toBe(2);
            expect(io.read(ct, 1568).every(b => b === 0) && io.read(ss, 32).every(b => b === 0)).toBe(true);
        });
    });
});

describe('ML-DSA-87 in wasm against NIST ACVP vectors (FIPS 204)', () => {
    it('derives the published public keys from the seed', () => {
        for (const t of DSA.ml_dsa87_keygen) {
            expect(toHex(raw(io => { const o = io.out(2592); expect(x.mldsa87_keygen(io.put(hex(t.seed)), o)).toBe(0); return io.read(o, 2592); })), `tcId ${t.tcId}`).toBe(t.pk);
        }
    });

    it('accepts exactly the valid signatures (pure, with context)', async () => {
        expect(DSA.ml_dsa87_sigver.some(t => !t.testPassed)).toBe(true);
        for (const t of DSA.ml_dsa87_sigver) {
            expect(await run('dsa.verify', { publicKey: hex(t.pk), message: hex(t.message), signature: hex(t.signature), ctx: hex(t.context) }), `tcId ${t.tcId}: ${t.reason}`).toBe(t.testPassed);
        }
    });

    it('accepts the deterministic sigGen vectors, which noble reproduces byte for byte', async () => {
        expect(DSA.ml_dsa87_siggen_deterministic.length).toBeGreaterThan(0);
        for (const t of DSA.ml_dsa87_siggen_deterministic) {
            const sig = noble.ml_dsa87.sign(hex(t.message), hex(t.sk), { context: hex(t.context), extraEntropy: false });
            expect(toHex(sig), `tcId ${t.tcId}`).toBe(t.signature);
            expect(await run('dsa.verify', { publicKey: hex(t.pk), message: hex(t.message), signature: sig, ctx: hex(t.context) })).toBe(true);
        }
    });
});

describe('ML-DSA-87 in wasm against noble', () => {
    it('signs byte for byte like noble under every context the web formats use', async () => {
        for (let i = 0; i < 4; i++) {
            const seed = fill(32, 50 + i), ref = noble.ml_dsa87.keygen(seed);
            const { handle, publicKey } = await run('dsa.load', { seed: seed.slice() });
            expect(toHex(publicKey)).toBe(toHex(ref.publicKey));
            for (const ctx of [...CONTEXTS, '']) {
                const message = fill(100 + 300 * i, i);
                const sig = await run('dsa.sign', { handle, message, ctx });
                expect(toHex(sig)).toBe(toHex(noble.ml_dsa87.sign(message, ref.secretKey, { context: new TextEncoder().encode(ctx), extraEntropy: false })));
                expect(await run('dsa.verify', { publicKey, message, signature: sig, ctx })).toBe(true);
                expect(noble.ml_dsa87.verify(sig, message, publicKey, { context: new TextEncoder().encode(ctx) })).toBe(true);
                expect(await run('dsa.verify', { publicKey, message, signature: sig, ctx: 'proxion-other-v1' })).toBe(false);
            }
            expect(await run('release', { handle })).toBe(true);
            await expect(run('dsa.sign', { handle, message: fill(4, 1), ctx: '' })).rejects.toThrow(/bad handle/);
        }
    });

    it('accepts hedged noble signatures and refuses malformed input without throwing', async () => {
        const seed = fill(32, 9), ref = noble.ml_dsa87.keygen(seed), message = fill(64, 3), ctx = CONTEXTS[1];
        const hedged = noble.ml_dsa87.sign(message, ref.secretKey, { context: new TextEncoder().encode(ctx) });
        expect(await run('dsa.verify', { publicKey: ref.publicKey, message, signature: hedged, ctx })).toBe(true);
        const altered = message.slice(); altered[0] ^= 1;
        for (const args of [
            { publicKey: ref.publicKey, message: altered, signature: hedged, ctx },
            { publicKey: ref.publicKey.slice(1), message, signature: hedged, ctx },
            { publicKey: ref.publicKey, message, signature: hedged.slice(1), ctx },
            { publicKey: ref.publicKey, message, signature: hedged, ctx: 'x'.repeat(256) },
            { publicKey: 'nope', message, signature: hedged, ctx },
        ]) expect(await run('dsa.verify', args)).toBe(false);
        await expect(run('dsa.sign', { handle: 1, message, ctx: 'x'.repeat(256) })).rejects.toThrow(/context/);
        // A key that shares the cache tag with another but differs later is not confused with it.
        const other = ref.publicKey.slice(); other[2000] ^= 1;
        expect(await run('dsa.verify', { publicKey: other, message, signature: hedged, ctx })).toBe(false);
        expect(await run('dsa.verify', { publicKey: ref.publicKey, message, signature: hedged, ctx })).toBe(true);
    });

    it('verifies the ML-DSA-87 signatures in the shared vectors (made by the gateway, reproduced by the native core)', async () => {
        const id = SHARED.identity;
        expect(toHex(await run('dsa.keygen', { seed: hex(id.mldsa87_seed) }))).toBe(toHex(b64u(id.pq_sig_pub)));
        expect(await run('dsa.verify', { publicKey: b64u(id.pq_sig_pub), message: hex(id.bind_message), signature: b64u(id.pq_sig_bind.mldsa87), ctx: '' })).toBe(true);
        const d = SHARED.descriptor;
        expect(await run('dsa.verify', { publicKey: b64u(id.pq_sig_pub), message: hex(d.signed_message), signature: b64u(d.descriptor.pq_sig), ctx: '' })).toBe(true);
        expect(await run('dsa.verify', { publicKey: b64u(id.pq_sig_pub), message: hex(d.signed_message), signature: b64u(d.descriptor.pq_sig), ctx: CONTEXTS[0] })).toBe(false);
    });
});

describe('MLKEM1024-P384 in the Worker engine', () => {
    for (const [label, e] of [['WebCrypto P-384', () => engine], ['noble P-384', () => plainEngine]]) {
        it(`matches noble for keygen, seeded encapsulation and decapsulation (${label})`, async () => {
            for (let i = 0; i < 5; i++) {
                const seed = fill(32, i), eseed = fill(80, 100 + i), ref = noble.ml_kem1024_p384.keygen(seed);
                expect(toHex(await run('kem.keygen', { seed: seed.slice() }, e()))).toBe(toHex(ref.publicKey));
                const mine = await run('kem.encaps', { publicKey: ref.publicKey, eseed }, e());
                const theirs = noble.ml_kem1024_p384.encapsulate(ref.publicKey, eseed);
                expect(toHex(mine.cipherText)).toBe(toHex(theirs.cipherText));
                expect(toHex(mine.sharedSecret)).toBe(toHex(theirs.sharedSecret));
                // Random encapsulation one way, decapsulation the other, with a loaded key and a seed.
                const fresh = await run('kem.encaps', { publicKey: ref.publicKey }, e());
                expect(toHex(noble.ml_kem1024_p384.decapsulate(fresh.cipherText, seed))).toBe(toHex(fresh.sharedSecret));
                const { handle, publicKey } = await run('kem.load', { seed: seed.slice() }, e());
                expect(toHex(publicKey)).toBe(toHex(ref.publicKey));
                const nobleCt = noble.ml_kem1024_p384.encapsulate(ref.publicKey);
                expect(toHex(await run('kem.decaps', { handle, cipherText: nobleCt.cipherText }, e()))).toBe(toHex(nobleCt.sharedSecret));
                expect(toHex(await run('kem.decaps', { seed: seed.slice(), cipherText: nobleCt.cipherText }, e()))).toBe(toHex(nobleCt.sharedSecret));
                // A modified ML-KEM half decapsulates to noble's implicit-rejection secret.
                const bad = nobleCt.cipherText.slice(); bad[7] ^= 1;
                expect(toHex(await run('kem.decaps', { handle, cipherText: bad }, e()))).toBe(toHex(noble.ml_kem1024_p384.decapsulate(bad, seed)));
                // A P-384 half off the curve is refused, as noble refuses it.
                const offCurve = nobleCt.cipherText.slice(); offCurve[1600] ^= 1;
                expect(() => noble.ml_kem1024_p384.decapsulate(offCurve, seed)).toThrow();
                await expect(run('kem.decaps', { handle, cipherText: offCurve }, e())).rejects.toThrow();
                expect(await run('release', { handle }, e())).toBe(true);
                await expect(run('kem.decaps', { handle, cipherText: nobleCt.cipherText }, e())).rejects.toThrow(/unknown key/);
            }
        });
    }

    it('reproduces the shared PXE1 vectors (gateway and native core): seed to key, ciphertext to secret', async () => {
        expect(SHARED.envelopes.length).toBeGreaterThan(0);
        for (const v of SHARED.envelopes) {
            expect(toHex(await run('kem.keygen', { seed: hex(v.inbound_seed) }))).toBe(toHex(b64u(v.inbound_pub)));
            expect(toHex(await run('kem.decaps', { seed: hex(v.inbound_seed), cipherText: b64u(v.kem_ct) }))).toBe(v.shared_secret);
        }
    });

    it('refuses wrong sizes, a bad encapsulation seed and a bad public key', async () => {
        const ref = noble.ml_kem1024_p384.keygen(fill(32, 1));
        await expect(run('kem.keygen', { seed: fill(31, 1) })).rejects.toThrow(/seed/);
        await expect(run('kem.encaps', { publicKey: ref.publicKey.slice(1) })).rejects.toThrow(/public key/);
        await expect(run('kem.encaps', { publicKey: ref.publicKey, eseed: fill(79, 1) })).rejects.toThrow(/encapsulation seed/);
        const zeroScalar = fill(80, 2); zeroScalar.fill(0, 32);
        expect(() => noble.ml_kem1024_p384.encapsulate(ref.publicKey, zeroScalar)).toThrow();
        await expect(run('kem.encaps', { publicKey: ref.publicKey, eseed: zeroScalar })).rejects.toThrow(/rejection/);
        const badEc = ref.publicKey.slice(); badEc[1600] ^= 1;
        await expect(run('kem.encaps', { publicKey: badEc })).rejects.toThrow();
        await expect(run('kem.decaps', { seed: fill(32, 1), cipherText: fill(1664, 1) })).rejects.toThrow(/ciphertext/);
        await expect(run('nope', {})).rejects.toThrow(/unknown operation/);
    });

    it('wipes the seeds it is given', async () => {
        const a = fill(32, 1), b = fill(32, 2), c = fill(32, 3);
        const { handle } = await run('kem.load', { seed: a });
        await run('dsa.load', { seed: b });
        const { cipherText } = await run('kem.encaps', { publicKey: await run('kem.keygen', { seed: fill(32, 3) }) });
        await run('kem.decaps', { seed: c, cipherText });
        expect([a, b, c].every(s => s.every(v => v === 0))).toBe(true);
        await run('release', { handle });
    });

    it('derives the same P-384 public points as noble, and refuses scalars outside [1, n)', () => {
        const n = hex('ffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973');
        const point = (scalar) => raw(({ put, out, read }) => {
            const pt = out(97);
            return { status: x.p384_public_point(put(scalar), pt), point: read(pt, 97) };
        });
        const nMinus1 = n.slice(); nMinus1[47] -= 1;
        for (const scalar of [fill(48, 1), fill(48, 200), nMinus1, Uint8Array.from({ length: 48 }, (_, i) => (i === 47 ? 1 : 0)),
            ...Array.from({ length: 16 }, () => noble.p384.utils.randomSecretKey())]) {
            const got = point(scalar);
            expect(got.status).toBe(0);
            expect(toHex(got.point)).toBe(toHex(noble.p384.getPublicKey(scalar, false)));
        }
        for (const bad of [new Uint8Array(48), n, new Uint8Array(48).fill(0xff)]) {
            expect(point(bad)).toEqual({ status: 2, point: new Uint8Array(97) });
        }
    });

    it('builds a PKCS #8 P-384 key WebCrypto imports, with the point it names', async () => {
        const scalar = fill(48, 5), point = noble.p384.getPublicKey(scalar, false);
        const der = p384Pkcs8(scalar, point);
        expect(der.length).toBe(185);
        const key = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDH', namedCurve: 'P-384' }, true, ['deriveBits']);
        const jwk = await crypto.subtle.exportKey('jwk', key);
        expect(toHex(Buffer.from(jwk.x, 'base64url'))).toBe(toHex(point.subarray(1, 49)));
        expect(toHex(Buffer.from(jwk.d, 'base64url'))).toBe(toHex(scalar));
    });

    it('passes its start-up self-test against noble', async () => {
        await expect(engine.selfTest(noble)).resolves.toEqual({ ec: 'webcrypto' });
        await expect(plainEngine.selfTest(noble)).resolves.toEqual({ ec: 'noble' });
        // A noble that disagrees fails the start, so the page keeps noble.
        const liar = { ...noble, ml_dsa87: { ...noble.ml_dsa87, sign: (...a) => { const s = noble.ml_dsa87.sign(...a); s[0] ^= 1; return s; } } };
        await expect(engine.selfTest(liar)).rejects.toThrow(/ML-DSA signature differs/);
    });
});

// A Worker stand-in that runs the engine on this thread through structured
// clones. `own` gives it an engine of its own, which `wipe` may zero.
function inProcessWorker({ breakAfter = Infinity, failInit = false, own = false } = {}) {
    let calls = 0;
    const mine = own ? createPqEngine(WASM, { p384: noble.p384 }) : null;
    const w = {
        terminated: false, wiped: false,
        engine: mine,
        onmessage: null, onerror: null, onmessageerror: null,
        postMessage(msg, transfer = []) {
            const data = structuredClone(msg, { transfer });
            queueMicrotask(async () => {
                if (w.terminated) return;
                if (++calls > breakAfter) { w.onerror?.({ preventDefault() {} }); return; }
                let reply;
                try {
                    const eng = mine ? await mine : engine;
                    if (data.op === 'init') { if (failInit) throw Error('no wasm'); reply = { id: data.id, ok: true, result: { ec: eng.ec } }; }
                    else if (data.op === 'wipe') { if (mine) eng.wipe(); w.wiped = true; reply = { id: data.id, ok: true, result: true }; }
                    else reply = { id: data.id, ok: true, result: await eng.run(data.op, data.args) };
                } catch (e) { reply = { id: data.id, ok: false, error: String(e.message) }; }
                if (!w.terminated) w.onmessage?.({ data: structuredClone(reply) });
            });
        },
        terminate() { w.terminated = true; },
    };
    return w;
}

describe('pq-wasm.js', () => {
    afterEach(() => pq._configurePqForTesting());

    it('uses the Worker and gives the same results as the noble functions', async () => {
        const workers = [];
        pq._configurePqForTesting({ worker: () => { const w = inProcessWorker(); workers.push(w); return w; } });
        expect(await pq.pqBackend()).toBe('wasm');
        const dseed = fill(32, 7), kseed = fill(32, 8), eseed = fill(80, 9), message = fill(300, 1);
        const signer = await pq.loadSigner(dseed);
        const ref = mldsa87KeyPair(dseed);
        expect(toHex(signer.publicKey)).toBe(toHex(ref.publicKey));
        const sig = await signer.sign(message, CONTEXTS[1]);
        expect(toHex(sig)).toBe(toHex(mldsa87Sign(ref.secretKey, message, CONTEXTS[1])));
        expect(await pq.pqVerify(signer.publicKey, message, sig, CONTEXTS[1])).toBe(true);
        expect(await pq.pqVerify(signer.publicKey, message, sig, CONTEXTS[0])).toBe(false);
        expect(await pq.pqVerify(signer.publicKey, message, 'junk', CONTEXTS[1])).toBe(false);
        expect(dseed).toEqual(fill(32, 7));

        const kp = await pq.kemKeyPair(kseed);
        expect(toHex(kp.publicKey)).toBe(toHex(kem1024KeyPair(kseed).publicKey));
        const a = await pq.kemEncapsulate(kp.publicKey, eseed), b = kem1024Encapsulate(kp.publicKey, eseed);
        expect(toHex(a.cipherText)).toBe(toHex(b.cipherText));
        expect(toHex(a.sharedSecret)).toBe(toHex(b.sharedSecret));
        expect(toHex(await pq.kemDecapsulate(b.cipherText, kseed))).toBe(toHex(b.sharedSecret));
        const key = await pq.loadKem(kseed);
        expect(toHex(await key.decapsulate(a.cipherText))).toBe(toHex(a.sharedSecret));
        key.release(); signer.release();
        await expect(key.decapsulate(a.cipherText)).rejects.toThrow(/released/);
        await expect(signer.sign(message, '')).rejects.toThrow(/released/);
        expect(workers.length).toBe(1);

        pq.resetPq();
        await new Promise(r => setTimeout(r, 0));
        expect(workers[0].terminated).toBe(true);
        expect(await pq.pqBackend()).toBe('wasm');
        expect(workers.length).toBe(2);
    });

    it('falls back to noble when the Worker cannot start, with identical results', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        pq._configurePqForTesting({ worker: () => inProcessWorker({ failInit: true }) });
        expect(await pq.pqBackend()).toBe('js');
        expect(warn).toHaveBeenCalledWith('PQ wasm unavailable, using JS:', 'no wasm');
        const signer = await pq.loadSigner(fill(32, 7));
        const sig = await signer.sign(fill(10, 1), CONTEXTS[2]);
        expect(toHex(sig)).toBe(toHex(mldsa87Sign(mldsa87KeyPair(fill(32, 7)).secretKey, fill(10, 1), CONTEXTS[2])));
        expect(await pq.pqVerify(signer.publicKey, fill(10, 1), sig, CONTEXTS[2])).toBe(true);
        const kp = await pq.kemKeyPair(fill(32, 8));
        const enc = await pq.kemEncapsulate(kp.publicKey, fill(80, 9));
        expect(toHex(enc.sharedSecret)).toBe(toHex(kem1024Encapsulate(kp.publicKey, fill(80, 9)).sharedSecret));
        const key = await pq.loadKem(fill(32, 8));
        expect(toHex(await key.decapsulate(enc.cipherText))).toBe(toHex(enc.sharedSecret));
        warn.mockRestore();
    });

    it('locking wipes and ends the Worker, fails calls in flight and starts none until unlocked', async () => {
        const workers = [];
        pq._configurePqForTesting({ worker: () => { const w = inProcessWorker({ own: true }); workers.push(w); return w; } });
        const dseed = fill(32, 7), kseed = fill(32, 8), message = fill(300, 1);
        const signer = await pq.loadSigner(dseed), key = await pq.loadKem(kseed);
        const sig = await signer.sign(message, CONTEXTS[1]);
        const { cipherText, sharedSecret } = await pq.kemEncapsulate(key.publicKey);
        expect(toHex(await key.decapsulate(cipherText))).toBe(toHex(sharedSecret));
        const engine0 = await workers[0].engine;

        // In flight when the lock comes: rejected, not answered by noble.
        const inFlight = [signer.sign(message, CONTEXTS[1]), key.decapsulate(cipherText), pq.kemDecapsulate(cipherText, kseed), pq.loadSigner(dseed)];
        const locking = pq.lockPq();
        expect(pq.pqLocked()).toBe(true);
        for (const p of inFlight) await expect(p).rejects.toThrow(/stopped/);
        await locking;
        expect(workers[0].wiped).toBe(true);
        expect(workers[0].terminated).toBe(true);
        expect(new Uint8Array(engine0._exports.memory.buffer).every(b => b === 0)).toBe(true);
        await expect(engine0.run('dsa.verify', { publicKey: signer.publicKey, message, signature: sig })).rejects.toThrow(/wiped/);

        // Locked: old handles and every secret operation fail; public ones use noble, no Worker starts.
        await expect(signer.sign(message, CONTEXTS[1])).rejects.toThrow(/stopped/);
        await expect(key.decapsulate(cipherText)).rejects.toThrow(/stopped/);
        await expect(pq.loadSigner(dseed)).rejects.toThrow(/locked/);
        await expect(pq.loadKem(kseed)).rejects.toThrow(/locked/);
        await expect(pq.kemDecapsulate(cipherText, kseed)).rejects.toThrow(/locked/);
        await expect(pq.kemKeyPair(kseed)).rejects.toThrow(/locked/);
        expect(await pq.pqVerify(signer.publicKey, message, sig, CONTEXTS[1])).toBe(true);
        const enc = await pq.kemEncapsulate(key.publicKey);
        expect(enc.cipherText.length).toBe(1665);
        expect(workers.length).toBe(1);

        // Unlocked: a fresh Worker, the same keys and bytes.
        pq.unlockPq();
        const again = await pq.loadSigner(dseed), key2 = await pq.loadKem(kseed);
        expect(workers.length).toBe(2);
        expect(toHex(await again.sign(message, CONTEXTS[1]))).toBe(toHex(sig));
        expect(toHex(await key2.decapsulate(enc.cipherText))).toBe(toHex(enc.sharedSecret));
        await expect(signer.sign(message, CONTEXTS[1])).rejects.toThrow(/stopped/);
        expect(await pq.pqBackend()).toBe('wasm');
    });

    it('locking during the Worker start ends it once it is up', async () => {
        const workers = [];
        pq._configurePqForTesting({ worker: () => { const w = inProcessWorker({ own: true }); workers.push(w); return w; } });
        const loading = pq.loadSigner(fill(32, 7));
        await pq.lockPq();
        await expect(loading).rejects.toThrow(/stopped/);
        expect(workers.length).toBe(1);
        expect(workers[0].terminated).toBe(true);
    });

    it('locking wipes keys held by the noble fallback', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        pq._configurePqForTesting({ worker: () => inProcessWorker({ failInit: true }) });
        const signer = await pq.loadSigner(fill(32, 7)), key = await pq.loadKem(fill(32, 8));
        const { cipherText } = await pq.kemEncapsulate(key.publicKey);
        await pq.lockPq();
        await expect(signer.sign(fill(10, 1), '')).rejects.toThrow(/stopped/);
        await expect(key.decapsulate(cipherText)).rejects.toThrow(/stopped/);
        pq.unlockPq();
        expect(await pq.pqBackend()).toBe('js');
        warn.mockRestore();
    });

    it('a Worker that never answers the wipe is terminated anyway', async () => {
        vi.useFakeTimers();
        try {
            const w = inProcessWorker();
            const post = w.postMessage;
            w.postMessage = (msg, t) => { if (msg.op !== 'wipe') post(msg, t); };
            pq._configurePqForTesting({ worker: () => w });
            const ready = pq.pqBackend();
            await vi.runAllTimersAsync();
            expect(await ready).toBe('wasm');
            const locking = pq.lockPq();
            await vi.advanceTimersByTimeAsync(1000);
            await locking;
            expect(w.terminated).toBe(true);
        } finally { vi.useRealTimers(); }
    });

    it('sends stateless operations to noble if the Worker dies; loaded keys then fail', async () => {
        pq._configurePqForTesting({ worker: () => inProcessWorker({ breakAfter: 3 }) });
        const signer = await pq.loadSigner(fill(32, 7));                    // init, dsa.load
        const sig = await signer.sign(fill(10, 1), '');                       // dsa.sign
        expect(await pq.pqVerify(signer.publicKey, fill(10, 1), sig, '')).toBe(true); // dies here, noble answers
        await expect(signer.sign(fill(10, 1), '')).rejects.toThrow(/PQ worker failed/);
        const again = await pq.loadSigner(fill(32, 7));
        expect(toHex(await again.sign(fill(10, 1), ''))).toBe(toHex(sig));
        const kp = await pq.kemKeyPair(fill(32, 8));
        expect(toHex(kp.publicKey)).toBe(toHex(kem1024KeyPair(fill(32, 8)).publicKey));
    });
});
