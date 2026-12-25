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
// ends the Worker and every key in it (account change). `lockPq()` does the
// same when the App Lock locks, and until `unlockPq()` refuses every operation
// on a secret; verification and encapsulation to a peer's public key run with
// noble on this thread meanwhile, so no Worker starts while locked.
import { MLDSA87, mldsa87KeyPair, mldsa87Sign, mldsa87Verify } from './pq-sign.js';
import { MLKEM1024_P384, kem1024KeyPair, kem1024Encapsulate, kem1024Decapsulate } from './pq-kem.js';

const WORKER_URL = new URL('./pq-worker.js', import.meta.url);
const START_TIMEOUT_MS = 15000;
// How long a stopping Worker gets to zero its memory before it is terminated.
const WIPE_TIMEOUT_MS = 1000;

const copy = b => Uint8Array.from(b);
function bytes(value, length, label) {
    if (!(value instanceof Uint8Array) || (length !== undefined && value.length !== length)) throw Error(`Invalid ${label}`);
    return value;
}

// ── noble on this thread ─────────────────────────────────────────────────────

// Its loaded keys are wiped by `stop()`, like the Worker's.
function jsBackend() {
    const keys = new Set();
    let stopped = null;
    const live = () => { if (stopped) throw stopped; };
    const hold = (secret, label) => {
        let s = secret;
        const key = { use() { live(); if (!s) throw Error(label + ' released'); return s; }, wipe() { s?.fill(0); s = null; keys.delete(key); } };
        keys.add(key);
        return key;
    };
    return {
        name: 'js',
        stop() { stopped ||= Error('PQ stopped'); for (const key of [...keys]) key.wipe(); return Promise.resolve(); },
        async loadSigner(seed) {
            live();
            const { publicKey, secretKey } = mldsa87KeyPair(copy(seed));
            const sk = hold(secretKey, 'Signer');
            return { publicKey, sign: async (message, ctx) => mldsa87Sign(sk.use(), message, ctx), release: () => sk.wipe() };
        },
        verify: async (publicKey, message, signature, ctx) => mldsa87Verify(publicKey, message, signature, ctx),
        kemPublicKey: async seed => { live(); return kem1024KeyPair(copy(seed)).publicKey; },
        async loadKem(seed) {
            live();
            const s = hold(copy(seed), 'Key');
            const { publicKey } = kem1024KeyPair(s.use());
            return { publicKey, decapsulate: async cipherText => kem1024Decapsulate(cipherText, s.use()), release: () => s.wipe() };
        },
        encapsulate: async (publicKey, eseed) => kem1024Encapsulate(publicKey, eseed),
        decapsulate: async (cipherText, seed) => { live(); return kem1024Decapsulate(cipherText, seed); },
    };
}

// ── the Worker ───────────────────────────────────────────────────────────────

function workerBackend(worker) {
    const pending = new Map();
    let next = 1, dead = null, stopped = false;
    const end = (err) => {
        dead = err;
        for (const { reject } of pending.values()) reject(err);
        pending.clear();
    };
    const terminate = () => { try { worker.terminate(); } catch { /* Gone. */ } };
    const fail = (err) => {
        if (dead) return;
        end(err);
        terminate();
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
    // to noble; keys already loaded into it fail from then on. A Worker that was
    // stopped (lock, account change) fails everything still in flight: no
    // secret moves to noble after a lock.
    const fallback = jsBackend();
    const orJs = (fn, alt) => async (...a) => {
        if (dead && !stopped) return alt(...a);
        try { return await fn(...a); } catch (e) { if (dead && !stopped) return alt(...a); throw e; }
    };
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
        // Fails every pending call, asks the Worker to zero its keys and module
        // memory, and terminates it once it has (or after WIPE_TIMEOUT_MS).
        stop() {
            if (stopped) return Promise.resolve();
            stopped = true;
            fallback.stop();
            if (dead) { terminate(); return Promise.resolve(); }
            end(Error('PQ worker stopped'));
            return new Promise(resolve => {
                const id = next++;
                let timer = null;
                const done = () => { clearTimeout(timer); pending.delete(id); terminate(); resolve(); };
                timer = setTimeout(done, WIPE_TIMEOUT_MS);
                pending.set(id, { resolve: done, reject: done });
                try { worker.postMessage({ id, op: 'wipe', args: {} }); } catch { done(); }
            });
        },
        loadSigner: orJs(async seed => {
            const [s, t] = secret(bytes(seed, MLDSA87.seed, 'ML-DSA-87 seed'));
            const { handle, publicKey } = await call('dsa.load', { seed: s }, t);
            let live = true;
            return {
                publicKey,
                sign: (message, ctx) => live ? call('dsa.sign', { handle, message, ctx }) : Promise.reject(Error('Signer released')),
                release() { if (live) { live = false; call('release', { handle }).catch(() => {}); } },
            };
        }, fallback.loadSigner),
        verify: orJs(async (publicKey, message, signature, ctx) => {
            if (!(publicKey instanceof Uint8Array) || !(message instanceof Uint8Array) || !(signature instanceof Uint8Array)) return false;
            return await call('dsa.verify', { publicKey, message, signature, ctx }) === true;
        }, fallback.verify),
        kemPublicKey: orJs(async seed => {
            const [s, t] = secret(bytes(seed, MLKEM1024_P384.seed, 'MLKEM1024-P384 seed'));
            return call('kem.keygen', { seed: s }, t);
        }, fallback.kemPublicKey),
        loadKem: orJs(async seed => {
            const [s, t] = secret(bytes(seed, MLKEM1024_P384.seed, 'MLKEM1024-P384 seed'));
            const { handle, publicKey } = await call('kem.load', { seed: s }, t);
            let live = true;
            return {
                publicKey,
                decapsulate: cipherText => live ? call('kem.decaps', { handle, cipherText: bytes(cipherText, MLKEM1024_P384.cipherText, 'MLKEM1024-P384 ciphertext') }) : Promise.reject(Error('Key released')),
                release() { if (live) { live = false; call('release', { handle }).catch(() => {}); } },
            };
        }, fallback.loadKem),
        encapsulate: orJs(async (publicKey, eseed) => {
            bytes(publicKey, MLKEM1024_P384.publicKey, 'MLKEM1024-P384 public key');
            if (eseed !== undefined) bytes(eseed, MLKEM1024_P384.eseed, 'MLKEM1024-P384 encapsulation seed');
            return call('kem.encaps', { publicKey, ...(eseed ? { eseed } : {}) });
        }, fallback.encapsulate),
        decapsulate: orJs(async (cipherText, seed) => {
            bytes(cipherText, MLKEM1024_P384.cipherText, 'MLKEM1024-P384 ciphertext');
            const [s, t] = secret(bytes(seed, MLKEM1024_P384.seed, 'MLKEM1024-P384 secret key'));
            return call('kem.decaps', { seed: s, cipherText }, t);
        }, fallback.decapsulate),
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
    if (makeWorker === defaultWorker && !workerAvailable()) return jsBackend();
    let backend;
    try {
        backend = workerBackend(makeWorker());
        await backend.start();
        return backend;
    } catch (e) {
        // No wasm here (CSP, old engine, failed self-test): noble gives the same bytes.
        console.warn('PQ wasm unavailable, using JS:', e?.message || e);
        return jsBackend();
    }
}

let locked = null;
function active() {
    if (!current) current = choose();
    return current;
}
// Operations that take or hold a secret: refused while locked.
function secretBackend() {
    if (locked) return Promise.reject(locked);
    return active();
}
// Operations on public keys only: noble on this thread while locked.
const LOCKED_PUBLIC = jsBackend();
function publicBackend() {
    return locked ? Promise.resolve(LOCKED_PUBLIC) : active();
}

/** 'wasm' or 'js', once the Worker has started or been ruled out. */
export async function pqBackend() { return (await active()).name; }

/**
 * Ends the Worker (zeroing its memory first) and every key loaded into it, and
 * fails whatever was still running; the next call starts afresh. Resolves once
 * the Worker is gone.
 */
export function resetPq() {
    const was = current;
    current = null;
    return was ? was.then(b => b.stop(), () => {}) : Promise.resolve();
}

/** App Lock locked: `resetPq()`, then refuse secrets and start no Worker until `unlockPq()`. */
export function lockPq() {
    locked = Error('PQ keys locked');
    return resetPq();
}

/** App Lock unlocked: the next operation starts a fresh Worker. */
export function unlockPq() { locked = null; }

/** True between `lockPq()` and `unlockPq()`. */
export function pqLocked() { return !!locked; }

/** For the tests: a Worker factory (or null for the default) and a fresh start. */
export function _configurePqForTesting({ worker = null } = {}) {
    resetPq();
    locked = null;
    makeWorker = worker || defaultWorker;
}

/** ML-DSA-87 signer from a 32-byte seed: { publicKey, sign(message, ctx), release() }. */
export async function loadSigner(seed) { return (await secretBackend()).loadSigner(seed); }

/** Never throws: false for any malformed key, signature or mismatch. */
export async function pqVerify(publicKey, message, signature, ctx) {
    try { return await (await publicBackend()).verify(publicKey, message, signature, ctx) === true; } catch { return false; }
}

/** MLKEM1024-P384 key pair; the secret key is the 32-byte seed (random when omitted). */
export async function kemKeyPair(seed = crypto.getRandomValues(new Uint8Array(MLKEM1024_P384.seed))) {
    bytes(seed, MLKEM1024_P384.seed, 'MLKEM1024-P384 seed');
    return { publicKey: await (await secretBackend()).kemPublicKey(seed), secretKey: seed };
}

/** A decapsulation key from its seed: { publicKey, decapsulate(cipherText), release() }. */
export async function loadKem(seed) { return (await secretBackend()).loadKem(seed); }

/** Encapsulates to `publicKey` (1665 B). `eseed` (80 B) is only for known-answer tests. */
export async function kemEncapsulate(publicKey, eseed = undefined) { return (await publicBackend()).encapsulate(publicKey, eseed); }

/** Decapsulates `cipherText` (1665 B) under a 32-byte seed. */
export async function kemDecapsulate(cipherText, seed) { return (await secretBackend()).decapsulate(cipherText, seed); }
