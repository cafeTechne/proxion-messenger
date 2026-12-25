// Argon2id for App Lock: WebAssembly in a throwaway Worker when the browser has
// both, @noble/hashes on this thread otherwise. Both give the same bytes; the
// wasm path takes 2.5 to 3 times less CPU and keeps the page thread free.
//
// Same call shape as noble's argon2idAsync: (password, salt, { m, t, p, dkLen,
// key, personalization }) -> Promise<Uint8Array>.
import { argon2idAsync } from './pq.bundle.js';

const WORKER_URL = new URL('./argon2-worker.js', import.meta.url);

function wasmWorkerAvailable() {
    return typeof Worker === 'function' && typeof WebAssembly === 'object' && typeof WebAssembly.instantiate === 'function';
}

const copy = (bytes) => bytes ? Uint8Array.from(bytes) : null;

// One Worker per derivation, terminated as soon as it answers or fails.
export function argon2idInWorker(password, salt, { m, t, p, dkLen = 32, key, personalization }, makeWorker) {
    return new Promise((resolve, reject) => {
        let worker;
        try { worker = makeWorker(); } catch (e) { reject(e); return; }
        const done = (fn, value) => { worker.terminate(); fn(value); };
        worker.onmessage = ({ data }) => {
            if (data?.ok && data.out instanceof Uint8Array && data.out.length === dkLen) done(resolve, data.out);
            else done(reject, Error(data?.error || 'Argon2 worker failed'));
        };
        worker.onerror = (ev) => { ev?.preventDefault?.(); done(reject, Error('Argon2 worker failed to start')); };
        worker.onmessageerror = () => done(reject, Error('Argon2 worker message error'));
        const req = { pass: copy(password), salt: copy(salt), secret: copy(key), ad: copy(personalization), m, t, p, dkLen };
        const transfer = [req.pass, req.secret].filter(Boolean).map(b => b.buffer);
        try { worker.postMessage(req, transfer); } catch (e) { req.pass.fill(0); done(reject, e); }
    });
}

const defaultWorker = () => new Worker(WORKER_URL, { type: 'module', name: 'proxion-argon2' });

export async function argon2id(password, salt, opts, { makeWorker = defaultWorker, fallback = argon2idAsync } = {}) {
    if (makeWorker !== defaultWorker || wasmWorkerAvailable()) {
        try {
            return await argon2idInWorker(password, salt, opts, makeWorker);
        } catch (e) {
            // No wasm here (CSP, old engine, low memory): the JS path gives the same bytes.
            console.warn('Argon2 wasm unavailable, using JS:', e?.message || e);
        }
    }
    return fallback(password, salt, opts);
}
