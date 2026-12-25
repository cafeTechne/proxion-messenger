// argon2.wasm (crates/proxion-wasm) against RFC 9106, the reference
// implementation, @noble/hashes and Python's cryptography, plus the Worker
// protocol and the JS fallback in argon2-wasm.js.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { argon2idAsync } from './pq.bundle.js';
import { argon2idWasm } from './argon2-worker.js';
import { argon2id, argon2idInWorker } from './argon2-wasm.js';
import { hashLine } from './scripts/build-argon2-wasm.mjs';
import { PASSPHRASE_KDF } from './applock-vault.js';

const file = (p) => fileURLToPath(new URL(p, import.meta.url));
const WASM = readFileSync(file('./argon2.wasm'));
const hex = (b) => Buffer.from(b).toString('hex');
const bytes = (n, v) => new Uint8Array(n).fill(v);
const utf8 = (s) => new TextEncoder().encode(s);

const derive = (req) => argon2idWasm(WASM, req);

describe('argon2.wasm', () => {
    it('matches its committed sha256 (CI rebuilds it from source and compares)', () => {
        expect(readFileSync(file('./argon2.wasm.sha256'), 'utf8')).toBe(hashLine(WASM));
    });

    it('imports nothing and exports only memory and the three functions', () => {
        const mod = new WebAssembly.Module(WASM);
        expect(WebAssembly.Module.imports(mod)).toEqual([]);
        expect(WebAssembly.Module.exports(mod).map(e => e.name).sort()).toEqual(['alloc_buf', 'argon2id', 'free_buf', 'memory']);
    });

    it('reproduces the RFC 9106 Argon2id vector (secret and associated data, p=4)', async () => {
        const out = await derive({ pass: bytes(32, 1), salt: bytes(16, 2), secret: bytes(8, 3), ad: bytes(12, 4), m: 32, t: 3, p: 4, dkLen: 32 });
        expect(hex(out)).toBe('0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659');
    });

    it('reproduces the reference implementation vector', async () => {
        const out = await derive({ pass: utf8('password'), salt: utf8('somesalt'), m: 65536, t: 2, p: 1, dkLen: 32 });
        expect(hex(out)).toBe('09316115d5cf24ed5a15a31a3ba326e5cf32edc24702987c02b6566f61913cf7');
    });

    it('matches Python cryptography 51 at the App Lock parameters', async () => {
        expect(PASSPHRASE_KDF).toEqual({ m: 65536, t: 3, p: 1 });
        const want = readFileSync(file('../crates/proxion-wasm/tests/app_vector.txt'), 'utf8').trim();
        const out = await derive({ pass: utf8('correct horse battery staple'), salt: bytes(16, 0x5a), ...PASSPHRASE_KDF, dkLen: 32 });
        expect(hex(out)).toBe(want);
    });

    it('matches noble for varied passphrases, salts and small parameters', async () => {
        const cases = [
            ['', 8, 8, 1, 1, 32], ['p', 16, 64, 1, 1, 32], ['passphrase \u00e9\u4e2d\ud83d\udd11', 16, 256, 2, 1, 32],
            ['x'.repeat(200), 32, 512, 3, 2, 64], ['short out', 16, 128, 1, 1, 16],
        ];
        for (const [pw, saltLen, m, t, p, dkLen] of cases) {
            const pass = utf8(pw), salt = Uint8Array.from({ length: saltLen }, (_, i) => i * 7 + m);
            const want = await argon2idAsync(pass, salt, { m, t, p, dkLen });
            expect(hex(await derive({ pass: pass.slice(), salt, m, t, p, dkLen }))).toBe(hex(want));
        }
        const key = bytes(8, 9), personalization = bytes(5, 7);
        const want = await argon2idAsync(utf8('k'), bytes(16, 1), { m: 64, t: 1, p: 1, dkLen: 32, key, personalization });
        expect(hex(await derive({ pass: utf8('k'), salt: bytes(16, 1), secret: key, ad: personalization, m: 64, t: 1, p: 1, dkLen: 32 }))).toBe(hex(want));
    });

    it('matches noble at the App Lock parameters', async () => {
        const pass = utf8('another passphrase'), salt = bytes(16, 0x11);
        const want = await argon2idAsync(pass, salt, { ...PASSPHRASE_KDF, dkLen: 32 });
        expect(hex(await derive({ pass: pass.slice(), salt, ...PASSPHRASE_KDF, dkLen: 32 }))).toBe(hex(want));
    });

    it('rejects bad parameters and short salts', async () => {
        await expect(derive({ pass: utf8('a'), salt: bytes(16, 0), m: 7, t: 1, p: 1, dkLen: 32 })).rejects.toThrow('bad parameters');
        await expect(derive({ pass: utf8('a'), salt: bytes(16, 0), m: 64, t: 0, p: 1, dkLen: 32 })).rejects.toThrow('bad parameters');
        await expect(derive({ pass: utf8('a'), salt: bytes(4, 0), m: 64, t: 1, p: 1, dkLen: 32 })).rejects.toThrow('bad input');
    });
});

// A Worker double that runs the real worker code in-process.
class FakeWorker {
    constructor({ fail = null } = {}) { this.fail = fail; this.terminated = false; FakeWorker.last = this; }
    postMessage(req, transfer) {
        this.transferred = transfer;
        queueMicrotask(async () => {
            if (this.fail === 'start') return this.onerror?.({ preventDefault() { } });
            try {
                const out = this.fail === 'compile' ? (() => { throw Error('CompileError: wasm-unsafe-eval') })() : await derive(req);
                this.onmessage?.({ data: { ok: true, out } });
            } catch (e) { this.onmessage?.({ data: { ok: false, error: e.message } }); }
        });
    }
    terminate() { this.terminated = true; }
}

describe('argon2-wasm.js', () => {
    const opts = { m: 64, t: 1, p: 1, dkLen: 32 };

    it('derives through a Worker, transfers its passphrase copy and terminates the Worker', async () => {
        const pass = utf8('pw'), salt = bytes(16, 3);
        const out = await argon2idInWorker(pass, salt, opts, () => new FakeWorker());
        expect(hex(out)).toBe(hex(await argon2idAsync(pass, salt, opts)));
        expect(FakeWorker.last.terminated).toBe(true);
        expect(FakeWorker.last.transferred).toHaveLength(1);
        expect(hex(pass)).toBe(hex(utf8('pw')));
    });

    it('falls back to noble with the same bytes when the Worker fails', async () => {
        const salt = bytes(16, 4);
        const want = hex(await argon2idAsync(utf8('pw'), salt, opts));
        for (const fail of ['start', 'compile']) {
            const fallback = vi.fn(argon2idAsync);
            const out = await argon2id(utf8('pw'), salt, opts, { makeWorker: () => new FakeWorker({ fail }), fallback });
            expect(hex(out)).toBe(want);
            expect(fallback).toHaveBeenCalledTimes(1);
            expect(FakeWorker.last.terminated).toBe(true);
        }
        const fallback = vi.fn(argon2idAsync);
        await argon2id(utf8('pw'), salt, opts, { makeWorker: () => { throw Error('no Worker') }, fallback });
        expect(fallback).toHaveBeenCalledTimes(1);
    });

    it('uses noble where there is no Worker (node)', async () => {
        expect(typeof Worker).toBe('undefined');
        const salt = bytes(16, 5);
        expect(hex(await argon2id(utf8('pw'), salt, opts))).toBe(hex(await argon2idAsync(utf8('pw'), salt, opts)));
    });
});
