// Long-lived dedicated module Worker for the web client's post-quantum
// operations: ML-KEM-1024 and ML-DSA-87 in WebAssembly (pq.wasm, built from
// crates/proxion-pq-wasm, with the public point of each P-384 scalar), the
// P-384 ECDH of MLKEM1024-P384 in WebCrypto.
// pq-wasm.js starts it once and keeps it: a DM signs and verifies on every
// message, so a Worker per call would cost more than the operation.
//
// Identity keys are loaded here once and used by handle: the ML-DSA signing
// key lives in the module's key table, the hybrid KEM seed and its P-384
// CryptoKey (not extractable) in this Worker. The page keeps only handles.
// On App Lock the page sends `wipe` (every key dropped, module memory zeroed)
// and then terminates the Worker; unlocking starts a fresh one.
//
// Before answering anything the Worker checks itself against noble on fixed
// inputs (hybrid keygen, encapsulation, decapsulation, ML-DSA keygen,
// deterministic signing and verification): a mismatch fails the start, and
// pq-wasm.js then uses noble on the page, which gives the same bytes.
//
// Request:  { id, op, args }                 (Uint8Arrays transferred)
// Response: { id, ok: true, result } | { id, ok: false, error }

import * as noble from './pq.bundle.js';

const STATUS = ['ok', 'bad input', 'bad key', 'bad handle', 'invalid', 'key table full'];
export const SIZES = Object.freeze({
    mlkemEk: 1568, mlkemCt: 1568, ss: 32, hybridSeed: 32, eseed: 80,
    ecScalar: 48, ecPoint: 97, hybridPub: 1665, hybridCt: 1665,
    dsaSeed: 32, dsaPub: 2592, dsaSig: 4627, maxCtx: 255,
});
const VK_CACHE = 32;
const enc = new TextEncoder();
const ctxBytes = ctx => ctx == null ? new Uint8Array(0) : typeof ctx === 'string' ? enc.encode(ctx) : ctx;
const P384_N = Uint8Array.from('ffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973'.match(/../g), h => parseInt(h, 16));
const EC = { name: 'ECDH', namedCurve: 'P-384' };

function bytes(value, length, label) {
    if (!(value instanceof Uint8Array) || (length !== undefined && value.length !== length)) throw Error(`Invalid ${label}`);
    return value;
}

function validScalar(s) {
    if (s.every(b => b === 0)) return false;
    for (let i = 0; i < s.length; i++) if (s[i] !== P384_N[i]) return s[i] < P384_N[i];
    return false;
}

// PKCS #8 for a P-384 key with its public point, so every engine imports it
// without computing the point itself. Bytes, not a JWK: the caller wipes it.
const PKCS8_HEAD = Uint8Array.from([
    0x30, 0x81, 0xb6, 0x02, 0x01, 0x00, 0x30, 0x10, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
    0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x22, 0x04, 0x81, 0x9e, 0x30, 0x81, 0x9b, 0x02, 0x01, 0x01, 0x04, 0x30,
]);
const PKCS8_MID = Uint8Array.from([0xa1, 0x64, 0x03, 0x62, 0x00]);
export function p384Pkcs8(scalar, point) {
    const out = new Uint8Array(PKCS8_HEAD.length + 48 + PKCS8_MID.length + 97);
    out.set(PKCS8_HEAD); out.set(scalar, PKCS8_HEAD.length);
    out.set(PKCS8_MID, PKCS8_HEAD.length + 48); out.set(point, PKCS8_HEAD.length + 48 + PKCS8_MID.length);
    return out;
}

/**
 * The operations over one pq.wasm instance. `subtle` does the P-384 ECDH when
 * it supports P-384; `p384` (noble's curve) does it otherwise. Public points
 * come from the wasm. Exported for the tests, which run it in node.
 */
export async function createPqEngine(wasmBytes, { p384, subtle = globalThis.crypto?.subtle, random = n => crypto.getRandomValues(new Uint8Array(n)) } = {}) {
    if (!p384) throw Error('PQ engine needs P-384');
    const x = (await WebAssembly.instantiate(wasmBytes, {})).instance.exports;

    // Each call's buffers, zeroed and freed when it returns or throws.
    function call(fn) {
        const bufs = [];
        const alloc = (n) => {
            const ptr = x.alloc_buf(n);
            if (!ptr) throw Error('PQ wasm: out of memory');
            bufs.push([ptr, n]);
            return ptr;
        };
        const io = {
            put(b) { if (!b.length) return 0; const p = alloc(b.length); new Uint8Array(x.memory.buffer, p, b.length).set(b); return p; },
            out: alloc,
            read: (p, n) => new Uint8Array(x.memory.buffer, p, n).slice(),
            check(status) { if (status !== 0) throw Error('PQ wasm: ' + (STATUS[status] || 'error ' + status)); },
        };
        try { return fn(io); } finally { for (const [p, n] of bufs) x.free_buf(p, n); }
    }

    // ── P-384: WebCrypto where it works, noble otherwise ─────────────────────
    let webEc = !!subtle;
    const pointOf = scalar => call(io => {
        const pt = io.out(SIZES.ecPoint);
        io.check(x.p384_public_point(io.put(scalar), pt));
        return io.read(pt, SIZES.ecPoint);
    });
    async function ecPrivate(scalar, point) {
        if (!webEc) return { scalar: scalar.slice() };
        const der = p384Pkcs8(scalar, point);
        try { return { key: await subtle.importKey('pkcs8', der, EC, false, ['deriveBits']) }; } finally { der.fill(0); }
    }
    async function ecdh(priv, peer) {
        if (priv.scalar) return p384.getSharedSecret(priv.scalar, peer, true).subarray(1);
        const pub = await subtle.importKey('raw', peer, EC, false, []);
        return new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: pub }, priv.key, 384));
    }
    async function ecEphemeral() {
        if (!webEc) {
            let scalar;
            do scalar = random(SIZES.ecScalar); while (!validScalar(scalar));
            try { return { priv: { scalar: scalar.slice() }, point: pointOf(scalar) }; } finally { scalar.fill(0); }
        }
        const kp = await subtle.generateKey(EC, false, ['deriveBits']);
        return { priv: { key: kp.privateKey }, point: new Uint8Array(await subtle.exportKey('raw', kp.publicKey)) };
    }
    const forget = priv => priv?.scalar?.fill(0);

    const combine = (ssPq, ssEc, ctEc, pkEc) => call(io => {
        const out = io.out(SIZES.ss);
        io.check(x.hybrid_combine_ss(io.put(ssPq), io.put(ssEc), io.put(ctEc), io.put(pkEc), out));
        return io.read(out, SIZES.ss);
    });

    function expand(seed) {
        return call(io => {
            const ek = io.out(SIZES.mlkemEk), sc = io.out(SIZES.ecScalar), pt = io.out(SIZES.ecPoint);
            io.check(x.hybrid_expand(io.put(bytes(seed, SIZES.hybridSeed, 'MLKEM1024-P384 seed')), ek, sc, pt));
            return { ek: io.read(ek, SIZES.mlkemEk), scalar: io.read(sc, SIZES.ecScalar), point: io.read(pt, SIZES.ecPoint) };
        });
    }

    function kemKeygen(seed) {
        const { ek, scalar, point } = expand(seed);
        try {
            const publicKey = new Uint8Array(SIZES.hybridPub);
            publicKey.set(ek); publicKey.set(point, SIZES.mlkemEk);
            return { publicKey, point, scalar: scalar.slice() };
        } finally { scalar.fill(0); }
    }

    async function kemEncaps(publicKey, eseed) {
        bytes(publicKey, SIZES.hybridPub, 'MLKEM1024-P384 public key');
        if (eseed !== undefined) bytes(eseed, SIZES.eseed, 'MLKEM1024-P384 encapsulation seed');
        const ek = publicKey.subarray(0, SIZES.mlkemEk), pkEc = publicKey.slice(SIZES.mlkemEk);
        const m = eseed ? eseed.slice(0, 32) : random(32);
        let ssPq, ctPq, eph;
        try {
            ({ ssPq, ctPq } = call(io => {
                const ct = io.out(SIZES.mlkemCt), ss = io.out(SIZES.ss);
                io.check(x.mlkem1024_encaps(io.put(ek), io.put(m), ct, ss));
                return { ctPq: io.read(ct, SIZES.mlkemCt), ssPq: io.read(ss, SIZES.ss) };
            }));
            if (eseed) {
                const scalar = eseed.slice(32);
                try {
                    if (!validScalar(scalar)) throw Error('rejection sampling failed');
                    const point = pointOf(scalar);
                    eph = { priv: await ecPrivate(scalar, point), point };
                } finally { scalar.fill(0); }
            } else {
                eph = await ecEphemeral();
            }
            const ssEc = await ecdh(eph.priv, pkEc);
            try {
                const cipherText = new Uint8Array(SIZES.hybridCt);
                cipherText.set(ctPq); cipherText.set(eph.point, SIZES.mlkemCt);
                return { cipherText, sharedSecret: combine(ssPq, ssEc, eph.point, pkEc) };
            } finally { ssEc.fill(0); }
        } finally { m.fill(0); ssPq?.fill(0); forget(eph?.priv); }
    }

    // `key`: { seed, priv, point } from kemLoad, or built here for one call.
    async function kemDecapsWith(key, cipherText) {
        bytes(cipherText, SIZES.hybridCt, 'MLKEM1024-P384 ciphertext');
        const ctPq = cipherText.subarray(0, SIZES.mlkemCt), ctEc = cipherText.slice(SIZES.mlkemCt);
        const { ssPq, scalar } = call(io => {
            const ss = io.out(SIZES.ss), sc = io.out(SIZES.ecScalar);
            io.check(x.hybrid_decaps(io.put(key.seed), io.put(ctPq), ss, sc));
            return { ssPq: io.read(ss, SIZES.ss), scalar: io.read(sc, SIZES.ecScalar) };
        });
        let priv = key.priv, point = key.point, own = false;
        try {
            if (!priv) { point = pointOf(scalar); priv = await ecPrivate(scalar, point); own = true; }
            const ssEc = await ecdh(priv, ctEc);
            try { return combine(ssPq, ssEc, ctEc, point); } finally { ssEc.fill(0); }
        } finally { ssPq.fill(0); scalar.fill(0); if (own) forget(priv); }
    }

    // ── handles ──────────────────────────────────────────────────────────────
    const kemKeys = new Map();
    let nextKem = 1;
    const vkCache = new Map();
    const signers = new Set();
    let wiped = false;

    async function kemLoad(seed) {
        bytes(seed, SIZES.hybridSeed, 'MLKEM1024-P384 seed');
        const { publicKey, point, scalar } = kemKeygen(seed);
        try {
            const priv = await ecPrivate(scalar, point);
            if (wiped) { forget(priv); throw Error('PQ engine wiped'); }
            const handle = 'k' + nextKem++;
            kemKeys.set(handle, { seed: seed.slice(), priv, point });
            return { handle, publicKey };
        } finally { scalar.fill(0); }
    }

    function dsaLoad(seed) {
        bytes(seed, SIZES.dsaSeed, 'ML-DSA-87 seed');
        return call(io => {
            const handle = x.mldsa87_load(io.put(seed));
            if (!handle) throw Error('PQ wasm: ML-DSA key not loaded');
            const pk = io.out(SIZES.dsaPub);
            const status = x.mldsa87_public(handle, pk);
            if (status !== 0) { x.key_free(handle); io.check(status); }
            signers.add(handle);
            return { handle, publicKey: io.read(pk, SIZES.dsaPub) };
        });
    }

    function dsaSign(handle, message, ctx) {
        const c = ctxBytes(ctx);
        if (c.length > SIZES.maxCtx) throw Error('ML-DSA-87 context too long');
        return call(io => {
            const sig = io.out(SIZES.dsaSig);
            io.check(x.mldsa87_sign(handle, io.put(bytes(message, undefined, 'message')), message.length, io.put(c), c.length, sig));
            return io.read(sig, SIZES.dsaSig);
        });
    }

    // A peer's decoded key, kept for its next message. Looked up by a prefix
    // and confirmed on the whole key, so no other key can stand in for it.
    function verifier(publicKey) {
        const tag = String.fromCharCode.apply(null, publicKey.subarray(0, 64));
        const hit = vkCache.get(tag);
        if (hit && hit.pub.every((b, i) => b === publicKey[i])) {
            vkCache.delete(tag); vkCache.set(tag, hit);
            return hit.handle;
        }
        if (hit) { x.key_free(hit.handle); vkCache.delete(tag); }
        const handle = call(io => x.mldsa87_vk_load(io.put(publicKey)));
        if (!handle) throw Error('PQ wasm: key table full');
        vkCache.set(tag, { pub: publicKey.slice(), handle });
        if (vkCache.size > VK_CACHE) {
            const [oldTag, old] = vkCache.entries().next().value;
            x.key_free(old.handle); vkCache.delete(oldTag);
        }
        return handle;
    }

    function dsaVerify(publicKey, message, signature, ctx) {
        try {
            if (!(publicKey instanceof Uint8Array) || publicKey.length !== SIZES.dsaPub) return false;
            if (!(signature instanceof Uint8Array) || signature.length !== SIZES.dsaSig) return false;
            if (!(message instanceof Uint8Array)) return false;
            const c = ctxBytes(ctx);
            if (c.length > SIZES.maxCtx) return false;
            const handle = verifier(publicKey);
            return call(io => x.mldsa87_verify(handle, io.put(message), message.length, io.put(c), c.length, io.put(signature)) === 0);
        } catch { return false; }
    }

    function release(handle) {
        if (typeof handle === 'string') {
            const key = kemKeys.get(handle);
            if (key) { key.seed.fill(0); forget(key.priv); kemKeys.delete(handle); }
            return !!key;
        }
        signers.delete(handle);
        return Number.isInteger(handle) && x.key_free(handle) === 0;
    }

    // App Lock or account change: drop every key, then zero the whole module
    // memory (key table, freed heap). The engine refuses everything after.
    function wipe() {
        if (wiped) return;
        wiped = true;
        for (const key of kemKeys.values()) { key.seed.fill(0); forget(key.priv); }
        kemKeys.clear();
        for (const handle of signers) x.key_free(handle);
        signers.clear();
        for (const { handle } of vkCache.values()) x.key_free(handle);
        vkCache.clear();
        new Uint8Array(x.memory.buffer).fill(0);
    }

    const ops = {
        'dsa.keygen': ({ seed }) => call(io => {
            const pk = io.out(SIZES.dsaPub);
            io.check(x.mldsa87_keygen(io.put(bytes(seed, SIZES.dsaSeed, 'ML-DSA-87 seed')), pk));
            return io.read(pk, SIZES.dsaPub);
        }),
        'dsa.load': ({ seed }) => { try { return dsaLoad(seed); } finally { seed?.fill?.(0); } },
        'dsa.sign': ({ handle, message, ctx }) => dsaSign(handle, message, ctx),
        'dsa.verify': ({ publicKey, message, signature, ctx }) => dsaVerify(publicKey, message, signature, ctx),
        'kem.keygen': ({ seed }) => { const k = kemKeygen(seed); k.scalar.fill(0); return k.publicKey; },
        'kem.load': async ({ seed }) => { try { return await kemLoad(seed); } finally { seed?.fill?.(0); } },
        'kem.encaps': ({ publicKey, eseed }) => kemEncaps(publicKey, eseed),
        'kem.decaps': async ({ handle, seed, cipherText }) => {
            if (handle !== undefined) {
                const key = kemKeys.get(handle);
                if (!key) throw Error('PQ: unknown key handle');
                return kemDecapsWith(key, cipherText);
            }
            try { return await kemDecapsWith({ seed: bytes(seed, SIZES.hybridSeed, 'MLKEM1024-P384 secret key') }, cipherText); } finally { seed.fill(0); }
        },
        release: ({ handle }) => release(handle),
    };

    async function run(op, args = {}) {
        if (wiped) throw Error('PQ engine wiped');
        const fn = Object.hasOwn(ops, op) ? ops[op] : null;
        if (!fn) throw Error('PQ: unknown operation ' + op);
        return fn(args);
    }

    // Fixed inputs through both implementations; any difference is fatal.
    async function selfTest({ ml_kem1024_p384, ml_dsa87 }) {
        const fill = (n, v) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + v) & 0xff);
        const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
        const seed = fill(32, 1), eseed = fill(80, 2);
        const tryWeb = async () => {
            const ref = ml_kem1024_p384.keygen(seed);
            const pub = kemKeygen(seed); pub.scalar.fill(0);
            if (!same(pub.publicKey, ref.publicKey)) throw Error('PQ self-test: KEM keygen differs');
            const enc1 = await kemEncaps(ref.publicKey, eseed);
            const enc2 = ml_kem1024_p384.encapsulate(ref.publicKey, eseed);
            if (!same(enc1.cipherText, enc2.cipherText) || !same(enc1.sharedSecret, enc2.sharedSecret)) throw Error('PQ self-test: KEM encapsulation differs');
            const fresh = await kemEncaps(ref.publicKey);
            const dec = await kemDecapsWith({ seed }, fresh.cipherText);
            if (!same(dec, ml_kem1024_p384.decapsulate(fresh.cipherText, seed)) || !same(dec, fresh.sharedSecret)) throw Error('PQ self-test: KEM decapsulation differs');
        };
        try { await tryWeb(); } catch (e) {
            if (!webEc) throw e;
            // WebCrypto without (correct) P-384 ECDH: noble does the curve half.
            webEc = false;
            await tryWeb();
        }
        const dseed = fill(32, 3), msg = fill(77, 4), ctx = 'proxion-dm-envelope-v1';
        const ref = ml_dsa87.keygen(dseed);
        const { handle, publicKey } = dsaLoad(dseed.slice());
        try {
            if (!same(publicKey, ref.publicKey)) throw Error('PQ self-test: ML-DSA keygen differs');
            const sig = dsaSign(handle, msg, ctx);
            if (!same(sig, ml_dsa87.sign(msg, ref.secretKey, { context: enc.encode(ctx), extraEntropy: false }))) throw Error('PQ self-test: ML-DSA signature differs');
            if (!dsaVerify(publicKey, msg, sig, ctx) || dsaVerify(publicKey, msg, sig, 'proxion-other-v1')) throw Error('PQ self-test: ML-DSA verify differs');
        } finally { release(handle); }
        return { ec: webEc ? 'webcrypto' : 'noble' };
    }

    return { run, selfTest, wipe, get ec() { return webEc ? 'webcrypto' : 'noble'; }, _exports: x };
}

// Results whose buffers can move to the page instead of being copied.
function transferables(result) {
    if (result instanceof Uint8Array) return [result.buffer];
    if (result && typeof result === 'object') return Object.values(result).filter(v => v instanceof Uint8Array).map(v => v.buffer);
    return [];
}

// Only when loaded as a Worker; the tests import this module in node.
if (typeof globalThis.WorkerGlobalScope === 'function' && self instanceof globalThis.WorkerGlobalScope) {
    const ready = (async () => {
        const res = await fetch(new URL('./pq.wasm', import.meta.url));
        if (!res.ok) throw Error('PQ wasm: HTTP ' + res.status);
        const engine = await createPqEngine(await res.arrayBuffer(), { p384: noble.p384 });
        const info = await engine.selfTest(noble);
        return { engine, info };
    })();
    ready.catch(() => {});
    self.onmessage = async ({ data }) => {
        const { id, op, args } = data || {};
        if (op === 'wipe') {
            // Even mid-start: wait for the engine, so a key loading now is wiped too.
            try { (await ready).engine.wipe(); } catch { /* Never started: nothing loaded. */ }
            self.postMessage({ id, ok: true, result: true });
            return;
        }
        try {
            const { engine, info } = await ready;
            const result = op === 'init' ? info : await engine.run(op, args);
            self.postMessage({ id, ok: true, result }, transferables(result));
        } catch (error) {
            self.postMessage({ id, ok: false, error: String(error?.message || error) });
        }
    };
}
