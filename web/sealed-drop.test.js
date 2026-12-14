import { describe, it, expect } from 'vitest';
import { sealDrop, openDrop, createSealedDrops, SEALED_DROP_STALE_MS } from './sealed-drop.js';
import { kem1024KeyPair, kem1024Decapsulate } from './pq-kem.js';

const BOB = 'https://bob.example/profile/card#me', EVE = 'https://eve.example/profile/card#me';
const b64u = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function party() {
    const seed = crypto.getRandomValues(new Uint8Array(32));
    return { pub: b64u(kem1024KeyPair(seed).publicKey), decapsulate: kem => kem1024Decapsulate(kem, seed) };
}
const SIGNAL = { type: 'voice_invite', from_webid: 'https://alice.example/profile/card#me', sdp_offer: 'v=0\r\nc=IN IP4 203.0.113.7\r\n', candidate: 'candidate:1 1 udp 2122 198.51.100.9 54400 typ host' };

describe('sealed call-inbox drops', () => {
    it('hides the SDP and addresses, and opens only for the recipient it is bound to', async () => {
        const bob = party(), eve = party();
        const env = await sealDrop(SIGNAL, { to: BOB, xwingPub: bob.pub });
        const wire = JSON.stringify(env);
        for (const leak of ['203.0.113.7', '198.51.100.9', 'voice_invite', 'sdp_offer', 'alice']) expect(wire).not.toContain(leak);
        expect(await openDrop(env, { to: BOB, decapsulate: bob.decapsulate })).toEqual(SIGNAL);
        expect(await openDrop(env, { to: BOB, decapsulate: eve.decapsulate })).toBeNull();
        expect(await openDrop({ ...env, to: EVE }, { to: EVE, decapsulate: bob.decapsulate })).toBeNull();
        expect(await openDrop({ ...env, ct: env.ct.replace(/^./, c => c === 'A' ? 'B' : 'A') }, { to: BOB, decapsulate: bob.decapsulate })).toBeNull();
    });

    it('seals every drop and refuses a contact without a key instead of sending plain text', async () => {
        const bob = party(), dropped = [];
        const pod = { podDropSignal: async (root, signal) => { dropped.push(signal); return true; }, podReadSignals: async () => [] };
        const drops = createSealedDrops({ peerXwing: async w => (w === BOB ? bob.pub : null), getSelfWebId: () => BOB,
            open: (env, to) => openDrop(env, { to, decapsulate: bob.decapsulate }) });
        const io = drops.wrap(pod);
        expect(await io.podDropSignal('https://bob.example/', SIGNAL, BOB)).toBe(true);
        expect(await io.podDropSignal('https://eve.example/', SIGNAL, EVE)).toBe(false);
        expect(await drops.sendDrop(pod.podDropSignal)('https://bob.example/', { ...SIGNAL, to_webid: BOB })).toBe(true);
        expect(dropped).toHaveLength(2);
        expect(dropped.every(d => d.type === 'sealed' && !JSON.stringify(d).includes('203.0.113.7'))).toBe(true);
    });

    it('opens sealed signals on read, keeps one meant for another device until it is stale', async () => {
        const bob = party(), otherDevice = party();
        let t = 1_000_000;
        const mine = await sealDrop(SIGNAL, { to: BOB, xwingPub: bob.pub });
        const theirs = await sealDrop(SIGNAL, { to: BOB, xwingPub: otherDevice.pub });
        const inbox = [{ url: 'u1', signal: mine }, { url: 'u2', signal: { ...theirs, at: t } }, { url: 'u3', signal: { type: 'voice_hangup' } }];
        const io = createSealedDrops({ peerXwing: async () => null, getSelfWebId: () => BOB, now: () => t,
            open: (env, to) => openDrop(env, { to, decapsulate: bob.decapsulate }) }).wrap({ podReadSignals: async () => inbox });
        expect((await io.podReadSignals()).map(i => [i.url, i.signal?.type ?? null])).toEqual([['u1', 'voice_invite'], ['u3', 'voice_hangup']]);
        t += SEALED_DROP_STALE_MS;
        expect((await io.podReadSignals()).map(i => [i.url, i.signal?.type ?? null])).toEqual([['u1', 'voice_invite'], ['u2', null], ['u3', 'voice_hangup']]);
    });
});
