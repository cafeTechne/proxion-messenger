// Dedicated module Worker for one Argon2id derivation in WebAssembly
// (argon2.wasm, built from crates/proxion-wasm). argon2-wasm.js starts one per
// derivation and terminates it once the answer arrives, so the 64 MiB of work
// memory goes away with the Worker. The module also wipes the passphrase and
// its work memory itself.
//
// Request:  { pass, salt, secret?, ad?, m, t, p, dkLen }   (Uint8Arrays transferred)
// Response: { ok: true, out } | { ok: false, error }

const STATUS = ['ok', 'bad parameters', 'out of memory', 'bad input'];

// Exported for the tests, which run it on the module bytes directly.
export async function argon2idWasm(wasmBytes, { pass, salt, secret = null, ad = null, m, t, p, dkLen }) {
    const x = (await WebAssembly.instantiate(wasmBytes, {})).instance.exports;
    const bufs = [];
    const place = (bytes) => {
        if (!bytes || !bytes.length) return 0;
        const ptr = x.alloc_buf(bytes.length);
        if (!ptr) throw Error('Argon2 wasm: out of memory');
        new Uint8Array(x.memory.buffer, ptr, bytes.length).set(bytes);
        bufs.push([ptr, bytes.length]);
        return ptr;
    };
    try {
        const pp = place(pass), sp = place(salt), kp = place(secret), ap = place(ad);
        const op = x.alloc_buf(dkLen);
        if (!op) throw Error('Argon2 wasm: out of memory');
        bufs.push([op, dkLen]);
        const status = x.argon2id(pp, pass.length, sp, salt.length, kp, secret?.length || 0,
            ap, ad?.length || 0, m, t, p, op, dkLen);
        if (status !== 0) throw Error('Argon2 wasm: ' + (STATUS[status] || 'error ' + status));
        return new Uint8Array(x.memory.buffer, op, dkLen).slice();
    } finally {
        for (const [ptr, len] of bufs) x.free_buf(ptr, len);
    }
}

async function handle(req) {
    try {
        const res = await fetch(new URL('./argon2.wasm', import.meta.url));
        if (!res.ok) throw Error('Argon2 wasm: HTTP ' + res.status);
        const out = await argon2idWasm(await res.arrayBuffer(), req);
        self.postMessage({ ok: true, out }, [out.buffer]);
    } catch (error) {
        self.postMessage({ ok: false, error: String(error?.message || error) });
    } finally {
        req?.pass?.fill?.(0);
    }
}

// Only when loaded as a Worker; the tests import this module in node.
if (typeof globalThis.WorkerGlobalScope === 'function' && self instanceof globalThis.WorkerGlobalScope) {
    self.onmessage = ({ data }) => { handle(data); };
}
