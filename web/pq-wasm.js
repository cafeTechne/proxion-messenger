// The web client's post-quantum operations, asynchronous: ML-DSA-87 and the
// MLKEM1024-P384 hybrid KEM in one long-lived Worker (pq-worker.js: RustCrypto
// in WebAssembly, P-384 in WebCrypto), or with noble on this thread when the
// browser has no Worker or WebAssembly, or the Worker fails its start-up
// self-test. Both give the same bytes: keys from a seed, deterministic
// signatures and, for a fixed encapsulation seed, ciphertexts and secrets.
//
// Loaded keys (`loadSigner`, `loadKem`) stay in the Worker; the page holds an
// object with the public key and methods that call it by handle. With the
// noble fallback they stay in this module instead, as before. `resetPq()`
// ends the Worker and every key in it (sign-out, App Lock).
import { MLDSA87, mldsa87KeyPair, mldsa87Sign, mldsa87Verify } from './pq-sign.js';
import { MLKEM1024_P384, kem1024KeyPair, kem1024Encapsulate, kem1024Decapsulate } from './pq-kem.js';

const WORKER_URL = new URL('./pq-worker.js', import.meta.url);
const START_TIMEOUT_MS = 15000;

const copy = b => Uint8Array.from(b);
function bytes(value, length, label) {
    if (!(value instanceof Uint8Array) || (length !== undefined && value.length !== length)) throw Error(`Invalid ${label}`);
    return value;
}

// ── noble on this thread ─────────────────────────────────────────────────────

const jsBackend = Object.freeze({
    name: 'js',
    async loadSigner(seed) {
        const { publicKey, secretKey } = mldsa87KeyPair(copy(seed));
        let sk = secretKey;
        return {
            publicKey,
            sign: async (message, ctx) => { if (!sk) throw Error('Signer released'); return mldsa87Sign(sk, message, ctx); },
            release() { sk?.fill(0); sk = null; },
        };
    },
    verify: async (publicKey, message, signature, ctx) => mldsa87Verify(publicKey, message, signature, ctx),
    kemPublicKey: async seed => kem1024KeyPair(copy(seed)).publicKey,
    async loadKem(seed) {
        let s = copy(seed);
        const { publicKey } = kem1024KeyPair(s);
        return {
            publicKey,
            decapsulate: async cipherText => { if (!s) throw Error('Key released'); return kem1024Decapsulate(cipherText, s); },
            release() { s?.fill(0); s = null; },
        };
    },
    encapsulate: async (publicKey, eseed) => kem1024Encapsulate(publicKey, eseed),
    decapsulate: async (cipherText, seed) => kem1024Decapsulate(cipherText, seed),
});

// ── the Worker ───────────────────────────────────────────────────────────────

function workerBackend(worker) {
    const pending = new Map();
    let next = 1, dead = null;
    const fail = (err) => {
        if (dead) return;
        dead = err;
        for (const { reject } of pending.values()) reject(err);
        pending.clear();
        try { worker.terminate(); } catch { /* Gone. */ }
    };
    worker.onmessage = ({ data }) => {
        const p = pending.get(data?.id);
        if (!p) return;
        pending.delete(data.id);
        if (data.ok) p.resolve(data.result); else p.reject(Error(data.error || 'PQ worker error'));
    };
    worker.onerror = (ev) => { ev?.preventDefault?.(); fail(Error('PQ worker failed')); };
    worker.onmessageerror = () => fail(Error('PQ worker message error'));
    // Secret inputs are copied and the copies transferred (the Worker wipes them);
    // the rest is cloned by postMessage.
    const call = (op, args = {}, transfer = []) => new Promise((resolve, reject) => {
        if (dead) { reject(dead); return; }
        const id = next++;
        pending.set(id, { resolve, reject });
        try { worker.postMessage({ id, op, args }, transfer.map(b => b.buffer)); } catch (e) { pending.delete(id); reject(e); }
    });
    const secret = b => { const c = copy(b); return [c, [c]]; };
    // If the Worker dies mid-session, stateless operations and new key loads go
    // to noble; keys already loaded into it fail from then on.
    const orJs = (fn, alt) => async (...a) => { if (dead) return alt(...a); try { return await fn(...a); } catch (e) { if (dead) return alt(...a); throw e; } };
    const backend = {
        name: 'wasm',
        async start() {
            let timer;
            try {
                return await Promise.race([
                    call('init'),
                    new Promise((_, reject) => { timer = setTimeout(() => reject(Error('PQ worker start timed out')), START_TIMEOUT_MS); }),
                ]);
            } catch (e) { fail(e); throw e; } finally { clearTimeout(timer); }
        },
        stop: () => fail(Error('PQ worker stopped')),
        loadSigner: orJs(async seed => {
            const [s, t] = secret(bytes(seed, MLDSA87.seed, 'ML-DSA-87 seed'));
            const { handle, publicKey } = await call('dsa.load', { seed: s }, t);
            let live = true;
            return {
                publicKey,
                sign: (message, ctx) => live ? call('dsa.sign', { handle, message, ctx }) : Promise.reject(Error('Signer released')),
                release() { if (live) { live = false; call('release', { handle }).catch(() => {}); } },
            };
        }, jsBackend.loadSigner),
        verify: orJs(async (publicKey, message, signature, ctx) => {
            if (!(publicKey instanceof Uint8Array) || !(message instanceof Uint8Array) || !(signature instanceof Uint8Array)) return false;
            return await call('dsa.verify', { publicKey, message, signature, ctx }) === true;
        }, jsBackend.verify),
        kemPublicKey: orJs(async seed => {
            const [s, t] = secret(bytes(seed, MLKEM1024_P384.seed, 'MLKEM1024-P384 seed'));
            return call('kem.keygen', { seed: s }, t);
        }, jsBackend.kemPublicKey),
        loadKem: orJs(async seed => {
            const [s, t] = secret(bytes(seed, MLKEM1024_P384.seed, 'MLKEM1024-P384 seed'));
            const { handle, publicKey } = await call('kem.load', { seed: s }, t);
            let live = true;
            return {
                publicKey,
                decapsulate: cipherText => live ? call('kem.decaps', { handle, cipherText: bytes(cipherText, MLKEM1024_P384.cipherText, 'MLKEM1024-P384 ciphertext') }) : Promise.reject(Error('Key released')),
                release() { if (live) { live = false; call('release', { handle }).catch(() => {}); } },
            };
        }, jsBackend.loadKem),
        encapsulate: orJs(async (publicKey, eseed) => {
            bytes(publicKey, MLKEM1024_P384.publicKey, 'MLKEM1024-P384 public key');
            if (eseed !== undefined) bytes(eseed, MLKEM1024_P384.eseed, 'MLKEM1024-P384 encapsulation seed');
            return call('kem.encaps', { publicKey, ...(eseed ? { eseed } : {}) });
        }, jsBackend.encapsulate),
        decapsulate: orJs(async (cipherText, seed) => {
            bytes(cipherText, MLKEM1024_P384.cipherText, 'MLKEM1024-P384 ciphertext');
            const [s, t] = secret(bytes(seed, MLKEM1024_P384.seed, 'MLKEM1024-P384 secret key'));
            return call('kem.decaps', { seed: s, cipherText }, t);
        }, jsBackend.decapsulate),
    };
    return backend;
}

function workerAvailable() {
    return typeof Worker === 'function' && typeof WebAssembly === 'object' && typeof WebAssembly.instantiate === 'function';
}

const defaultWorker = () => new Worker(WORKER_URL, { type: 'module', name: 'proxion-pq' });
let makeWorker = defaultWorker;
let current = null;

async function choose() {
    if (makeWorker === defaultWorker && !workerAvailable()) return jsBackend;
    let backend;
    try {
        backend = workerBackend(makeWorker());
        await backend.start();
        return backend;
    } catch (e) {
        // No wasm here (CSP, old engine, failed self-test): noble gives the same bytes.
        console.warn('PQ wasm unavailable, using JS:', e?.message || e);
        return jsBackend;
    }
}

function active() {
    if (!current) current = choose();
    return current;
}

/** 'wasm' or 'js', once the Worker has started or been ruled out. */
export async function pqBackend() { return (await active()).name; }

/** Ends the Worker and every key loaded into it; the next call starts afresh. */
export function resetPq() {
    const was = current;
    current = null;
    was?.then(b => b.stop?.(), () => {});
}

/** For the tests: a Worker factory (or null for the default) and a fresh start. */
export function _configurePqForTesting({ worker = null } = {}) {
    resetPq();
    makeWorker = worker || defaultWorker;
}

/** ML-DSA-87 signer from a 32-byte seed: { publicKey, sign(message, ctx), release() }. */
export async function loadSigner(seed) { return (await active()).loadSigner(seed); }

/** Never throws: false for any malformed key, signature or mismatch. */
export async function pqVerify(publicKey, message, signature, ctx) {
    try { return await (await active()).verify(publicKey, message, signature, ctx) === true; } catch { return false; }
}

/** MLKEM1024-P384 key pair; the secret key is the 32-byte seed (random when omitted). */
export async function kemKeyPair(seed = crypto.getRandomValues(new Uint8Array(MLKEM1024_P384.seed))) {
    bytes(seed, MLKEM1024_P384.seed, 'MLKEM1024-P384 seed');
    return { publicKey: await (await active()).kemPublicKey(seed), secretKey: seed };
}

/** A decapsulation key from its seed: { publicKey, decapsulate(cipherText), release() }. */
export async function loadKem(seed) { return (await active()).loadKem(seed); }

/** Encapsulates to `publicKey` (1665 B). `eseed` (80 B) is only for known-answer tests. */
export async function kemEncapsulate(publicKey, eseed = undefined) { return (await active()).encapsulate(publicKey, eseed); }

/** Decapsulates `cipherText` (1665 B) under a 32-byte seed. */
export async function kemDecapsulate(cipherText, seed) { return (await active()).decapsulate(cipherText, seed); }
