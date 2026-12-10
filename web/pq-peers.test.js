import { describe, expect, it } from 'vitest';
import { createPqPeers } from './pq-peers.js';

const memory = () => { const data = new Map(); return { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), data }; };
const device = { webId: 'https://pod.example/bob/profile/card#me', deviceId: 'did:key:z6MkBob' };

describe('post-quantum peer record', () => {
    it('remembers an advertisement across reloads and never forgets it when a later lookup omits the flag', () => {
        const storage = memory();
        const peers = createPqPeers({ storage });
        expect(peers.supports(device)).toBe(false);
        peers.observe(device, undefined);
        expect(peers.supports(device)).toBe(false);
        peers.observe(device, 1);
        peers.observe(device, undefined); // a blocked or stale signer fetch cannot downgrade
        expect(peers.supports(device)).toBe(true);
        expect(createPqPeers({ storage }).supports(device)).toBe(true);
        expect(peers.supports({ ...device, deviceId: 'did:key:z6MkOther' })).toBe(false);
    });
    it('ignores malformed input and survives unusable storage', () => {
        const peers = createPqPeers({ storage: { getItem: () => '{oops', setItem: () => { throw Error('full'); } } });
        peers.observe(null, 1); peers.observe({ webId: 'x' }, 1); peers.observe(device, 2);
        expect(peers.supports(device)).toBe(false);
        peers.observe(device, 1);
        expect(peers.supports(device)).toBe(true);
    });
});
