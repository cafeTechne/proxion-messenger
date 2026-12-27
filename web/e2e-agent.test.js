// The Python DM ratchet (dm_ratchet.py, used by proxion-mcp) against e2e.js,
// message by message. Skipped where the Python package is not installed.
import { describe, it, expect, vi, afterAll } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { IDBFactory } from 'fake-indexeddb';
import { createAuthContextTracker } from './auth-context.js';

let storage = {};
globalThis.localStorage = {
    getItem: k => Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null,
    setItem: (k, v) => { storage[k] = String(v); },
    removeItem: k => { delete storage[k]; },
    clear: () => { for (const k in storage) delete storage[k]; },
    key: i => Object.keys(storage)[i] ?? null,
    get length() { return Object.keys(storage).length; },
};
const session = { info: { isLoggedIn: false } };
const tracker = createAuthContextTracker(() => session.info);
vi.mock('./auth.js', () => ({
    authContext: () => tracker.current(),
    get solidSession() { return session; },
    podStorageRoot: () => null,
}));
vi.mock('./pod.js', () => ({ podPublishIdentityAcl: async () => true }));

import {
    initE2E, myX25519PubB64u, myXwingPubB64u, cachePeerPub, cachePeerXwing,
    ratchetEncrypt, ratchetDecrypt, ratchetSessionQuantumSafe,
} from './e2e.js';

const python = process.env.PROXION_PYTHON || 'python3';
const available = spawnSync(python, ['-c', 'import proxion_messenger_core.dm_ratchet'], { encoding: 'utf8' }).status === 0;

describe.skipIf(!available)('DM ratchet, browser and agent', () => {
    let child, waiting = [];
    const agent = request => new Promise((resolve, reject) => {
        waiting.push(reply => reply.error ? reject(Error(reply.error)) : resolve(reply));
        child.stdin.write(JSON.stringify(request) + '\n');
    });
    afterAll(() => child?.kill());

    const open = wire => ratchetDecrypt('agent', wire.content, wire.nonce, wire.msg_num, wire.ratchet_pub, wire.pn, {
        pqTransport: true, e2eV: wire.e2e_v, ...(wire.kem ? { kem: wire.kem } : {}), ...(wire.pq_pub ? { pqPub: wire.pq_pub } : {}),
        ...(wire.pq_ct ? { pqCt: wire.pq_ct, pqRef: wire.pq_ref } : {}) });
    const wireOf = e => ({ content: e.ciphertext, nonce: e.nonce, msg_num: e.msgNum, pn: e.pn, ratchet_pub: e.ratchetPub,
        e2e_v: e.e2eV, ...(e.kem ? { kem: e.kem } : {}), ...(e.pqPub ? { pq_pub: e.pqPub } : {}),
        ...(e.pqCt ? { pq_ct: e.pqCt, pq_ref: e.pqRef } : {}) });

    it('runs a post-quantum session both ways, with ratchet steps and late messages', async () => {
        child = spawn(python, ['scripts/agent-ratchet-driver.py'], { stdio: ['pipe', 'pipe', 'inherit'] });
        createInterface({ input: child.stdout }).on('line', line => waiting.shift()(JSON.parse(line)));
        globalThis.indexedDB = new IDBFactory();
        await initE2E();
        const keys = await agent({ cmd: 'keys' });
        const mine = myX25519PubB64u();
        cachePeerPub('agent', keys.pub); cachePeerXwing('agent', keys.xwing);
        const send = async text => wireOf(await ratchetEncrypt('agent', text, { pq: true }));
        const reply = async text => agent({ cmd: 'encrypt', text, peer_pub: mine, peer_xwing: myXwingPubB64u() });
        const read = async wire => agent({ cmd: 'decrypt', wire, peer_pub: mine });

        // The browser starts; the second message arrives first.
        const first = await send('héllo agent 🤖'), second = await send('second');
        expect(first.kem).toBeTruthy();
        expect((await read(second)).text).toBe('second');
        expect(await read(first)).toEqual({ text: 'héllo agent 🤖', pq: true });

        // Several turns, so both sides take post-quantum ratchet steps.
        let steps = 0;
        for (let turn = 0; turn < 4; turn++) {
            const back = await reply('from agent ' + turn);
            if (back.pq_ct) steps++;
            expect(await open(back)).toBe('from agent ' + turn);
            const again = await send('from browser ' + turn);
            if (again.pq_ct) steps++;
            expect((await read(again)).text).toBe('from browser ' + turn);
        }
        expect(steps).toBeGreaterThanOrEqual(4);
        expect(await ratchetSessionQuantumSafe('agent')).toBe(true);

        // A replay and a tampered message are refused without harming the session.
        await expect(read(second)).rejects.toThrow(/Error/);
        const next = await send('after');
        await expect(read({ ...next, content: next.content.slice(0, -4) + 'AAAA' })).rejects.toThrow(/Error/);
        expect((await read(next)).text).toBe('after');
    });

    it('lets the agent start a session the browser can read', async () => {
        const keys = await agent({ cmd: 'keys' });
        await agent({ cmd: 'reset' });
        localStorage.clear(); globalThis.indexedDB = new IDBFactory();
        const { _resetForTesting } = await import('./e2e.js');
        _resetForTesting(); await initE2E();
        cachePeerPub('agent', keys.pub); cachePeerXwing('agent', keys.xwing);
        const hello = await agent({ cmd: 'encrypt', text: 'agent first', peer_pub: myX25519PubB64u(), peer_xwing: myXwingPubB64u() });
        expect(hello.kem).toBeTruthy();
        expect(await open(hello)).toBe('agent first');
        const answer = wireOf(await ratchetEncrypt('agent', 'got it', { pq: true }));
        expect((await agent({ cmd: 'decrypt', wire: answer, peer_pub: myX25519PubB64u() })).text).toBe('got it');
    });
});
