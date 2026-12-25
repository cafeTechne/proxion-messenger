// App Lock and the PQ identity keys: locking ends the PQ Worker (its memory
// zeroed first) and fails PQ work in flight; the public keys stay known; unlocking
// loads the same keys into one fresh Worker and signing works again.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createAuthContextTracker } from './auth-context.js';
import { createRecordSealer } from './applock-vault.js';
import * as noble from './pq.bundle.js';
import { createPqEngine } from './pq-worker.js';
import * as pq from './pq-wasm.js';

function makeLS() {
    const m = new Map();
    return {
        getItem: k => (m.has(k) ? m.get(k) : null),
        setItem: (k, v) => { m.set(k, String(v)); },
        removeItem: k => { m.delete(k); },
        clear: () => m.clear(),
        key: i => Array.from(m.keys())[i] ?? null,
        get length() { return m.size; },
    };
}
globalThis.localStorage = makeLS();

const WEBID = 'https://pqlock.example/profile/card#me';
const session = {
    info: { isLoggedIn: true, webId: WEBID },
    fetch: vi.fn(async () => ({ ok: true, status: 200, text: async () => '', json: async () => ({}) })),
};
const tracker = createAuthContextTracker(() => session.info);
vi.mock('./auth.js', () => ({
    authContext: () => tracker.current(),
    get solidSession() { return session; },
    podStorageRoot: () => 'https://pqlock.example/',
}));
vi.mock('./pod.js', () => ({ podPublishIdentityAcl: async () => true }));

import {
    initE2E, _resetForTesting, e2eSetSealer, myPqSignerPubB64u, myXwingPubB64u, pqSignBytes, DM_SIGNATURE_CONTEXT,
} from './e2e.js';

const WASM = readFileSync(fileURLToPath(new URL('./pq.wasm', import.meta.url)));
const b64u = (s) => new Uint8Array(Buffer.from(s, 'base64url'));
const settle = () => new Promise(r => setTimeout(r, 20));

// Worker stand-ins, each with its own engine.
const workers = [];
function fakeWorker() {
    const engine = createPqEngine(WASM, { p384: noble.p384 });
    const w = {
        terminated: false, wiped: false, onmessage: null, onerror: null, onmessageerror: null,
        postMessage(msg, transfer = []) {
            const data = structuredClone(msg, { transfer });
            queueMicrotask(async () => {
                if (w.terminated) return;
                const eng = await engine;
                let reply;
                try {
                    if (data.op === 'init') reply = { id: data.id, ok: true, result: { ec: eng.ec } };
                    else if (data.op === 'wipe') { eng.wipe(); w.wiped = true; reply = { id: data.id, ok: true, result: true }; }
                    else reply = { id: data.id, ok: true, result: await eng.run(data.op, data.args) };
                } catch (e) { reply = { id: data.id, ok: false, error: String(e.message) }; }
                if (!w.terminated) w.onmessage?.({ data: structuredClone(reply) });
            });
        },
        terminate() { w.terminated = true; },
    };
    workers.push(w);
    return w;
}
const live = () => workers.filter(w => !w.terminated).length;

describe('App Lock and the PQ Worker', () => {
    beforeEach(() => {
        _resetForTesting();
        localStorage.clear();
        workers.length = 0;
        pq._configurePqForTesting({ worker: fakeWorker });
    });
    afterEach(() => { _resetForTesting(); pq._configurePqForTesting(); });

    it('ends the Worker on lock and reloads the same keys into one fresh Worker on unlock', async () => {
        const sealer = await createRecordSealer(new Uint8Array(32).fill(0x44));
        e2eSetSealer(sealer);
        await initE2E();
        const signerPub = myPqSignerPubB64u(), xwingPub = myXwingPubB64u();
        expect(signerPub).toBeTruthy();
        expect(live()).toBe(1);
        const bytes = new TextEncoder().encode('before the lock');
        const sig = await pqSignBytes(bytes);
        expect(await pq.pqVerify(b64u(signerPub), bytes, b64u(sig), DM_SIGNATURE_CONTEXT)).toBe(true);

        // A signature in flight when the lock comes fails; it is not made by noble.
        const inFlight = pqSignBytes(bytes);
        e2eSetSealer(null, { required: true });
        await expect(inFlight).rejects.toThrow(/stopped/);
        await settle();
        expect(live()).toBe(0);
        expect(workers[0].wiped).toBe(true);
        await expect(pqSignBytes(bytes)).rejects.toThrow(/locked/);
        expect(myPqSignerPubB64u()).toBe(signerPub);
        expect(myXwingPubB64u()).toBe(xwingPub);
        expect(pq.pqLocked()).toBe(true);
        expect(live()).toBe(0);

        e2eSetSealer(sealer);
        const after = new TextEncoder().encode('after the unlock');
        const sig2 = await pqSignBytes(after);
        expect(live()).toBe(1);
        expect(workers.length).toBe(2);
        expect(myPqSignerPubB64u()).toBe(signerPub);
        expect(myXwingPubB64u()).toBe(xwingPub);
        expect(await pq.pqVerify(b64u(signerPub), after, b64u(sig2), DM_SIGNATURE_CONTEXT)).toBe(true);

        // A second cycle behaves the same.
        e2eSetSealer(null, { required: true });
        await settle();
        expect(live()).toBe(0);
        e2eSetSealer(sealer);
        await settle(); await initE2E();
        expect(live()).toBe(1);
        expect(await pq.pqVerify(b64u(signerPub), after, b64u(await pqSignBytes(after)), DM_SIGNATURE_CONTEXT)).toBe(true);
    });

    it('starts no Worker and loads no key while locked', async () => {
        e2eSetSealer(null, { required: true });
        await initE2E();
        expect(myPqSignerPubB64u()).toBe(null);
        expect(workers.length).toBe(0);
    });
});
