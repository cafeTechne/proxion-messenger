import { describe, it, expect, vi } from 'vitest';
import { sealSecondary, sealedState, sealedHeaderOf, sealedPqValid, sealedDecryptOptions, openSecondary,
    encodeSealedPlain, KIND_EDIT, SEALED_FIELDS } from './e2e-secondary.js';
import { nativeChunkManifest, NATIVE_CHUNK_BYTES } from './native-media-protocol.js';
import { nativeMediaSendIdentity } from './native-media-send.js';
import { createDmOutbox } from './dm-outbox.js';

const PQ = { pq_ct: 'C'.repeat(2220), pq_ref: 'R'.repeat(16) };
const enc = { ciphertext: 'Y3Q', nonce: 'bm9uY2Vub25jZTEy', msgNum: 3, pn: 1, ratchetPub: 'A'.repeat(43) };

describe('post-quantum chain fields on sealed headers', () => {
    it('seals them when the chain has them and validates their shape', async () => {
        const plain = await sealSecondary(async () => enc, 'bob', KIND_EDIT, { id: 'm', text: 'x' });
        expect(Object.keys(plain)).toEqual(SEALED_FIELDS);
        const hdr = await sealSecondary(async () => ({ ...enc, pqCt: PQ.pq_ct, pqRef: PQ.pq_ref }), 'bob', KIND_EDIT, { id: 'm', text: 'x' });
        expect(hdr).toMatchObject(PQ);
        expect(sealedState(hdr)).toBe('sealed');
        expect(sealedState({ ...hdr, pq_ref: undefined })).toBe('unsupported');
        expect(sealedPqValid({ pq_ct: PQ.pq_ct, pq_ref: 'short' })).toBe(false);
        expect(sealedHeaderOf({ ...hdr, other: 1 })).toEqual(hdr);
        expect(sealedHeaderOf(plain)).toEqual(plain);
        expect(sealedDecryptOptions(hdr)).toEqual({ pqSteps: true, pqCt: PQ.pq_ct, pqRef: PQ.pq_ref });
        expect(sealedDecryptOptions(plain)).toEqual({ pqSteps: true });
    });

    it('passes them to the ratchet when opening a sealed event', async () => {
        const decrypt = vi.fn(async () => encodeSealedPlain(KIND_EDIT, { id: 'm', text: 'x' }));
        await openSecondary(decrypt, 'bob', { e2e: true, e2e_v: 1, content: 'c', nonce: 'n', msg_num: 0, pn: 0, ratchet_pub: 'r', ...PQ }, KIND_EDIT);
        expect(decrypt.mock.calls[0][6]).toEqual({ pqSteps: true, pqCt: PQ.pq_ct, pqRef: PQ.pq_ref });
    });

    it('binds them into native media digests and manifests, leaving old digests unchanged', async () => {
        const hdr = { e2e: true, e2e_v: 1, content: 'Y3Q', nonce: 'bm9uY2Vub25jZTEy', msg_num: 0, pn: 0, ratchet_pub: 'A'.repeat(43) };
        const row = pq => ({ hdr: { ...hdr, ...pq }, prepared: { ct: new Uint8Array(20) }, scope: 's', id: 'i', peer: 'p', peerPub: 'k' });
        const before = await nativeMediaSendIdentity(row({}));
        const after = await nativeMediaSendIdentity(row(PQ));
        expect(after.headerDigest).not.toBe(before.headerDigest);
        expect(before.headerDigest).toBe(await nativeMediaSendIdentity(row({})).then(r => r.headerDigest));
        const base = { ...hdr, size: NATIVE_CHUNK_BYTES + 1, chunk_count: 2, cipher_digest: 'a'.repeat(64), recipient_pub: 'B'.repeat(43) };
        expect(nativeChunkManifest({ ...base, ...PQ })).toMatchObject(PQ);
        expect(nativeChunkManifest(base).pq_ct).toBeUndefined();
        expect(() => nativeChunkManifest({ ...base, pq_ct: PQ.pq_ct })).toThrow('Invalid native chunk manifest');
    });
});

describe('outbox post-quantum modes', () => {
    it('asks for the handshake on pod routes and for the step alone on gateway routes', async () => {
        for (const [mode, expected] of [[true, { pq: true }], ['steps', { pq: true, pqInit: false }], [false, {}]]) {
            const disk = new Map(), seen = [];
            const outbox = createDmOutbox({
                e2e: {
                    listDmSendJobs: async () => [...disk.values()], saveDmSendJob: async job => { disk.set(job.id, JSON.parse(JSON.stringify(job))); },
                    removeDmSendJob: async id => disk.delete(id),
                    ratchetEncrypt: async (peer, text, opts) => { seen.push(opts); return { ...enc, ...(mode === 'steps' ? { pqPub: 'P', pqCt: 'C', pqRef: 'R' } : {}) }; },
                    hasPendingDmSend: async () => false, releaseDmSendHold: async () => true, finishDmSend: async () => true,
                },
                getScope: () => 's', persistMessage: async () => true, clearDelivery: async () => true,
                send: async () => {}, pqHandshake: () => mode,
            });
            await outbox.queue({ id: 'm1', peer: 'bob', actor: 'alice', device: 'd', pub: 'p', mode: 'single',
                entries: [{ peerId: 'bob', account: 'bob', primary: true }], route: { cmd: 'local_dm', target_webid: 'bob', content: 'hi' },
                record: { message_id: 'm1', thread_id: 't', from_webid: 'alice', content: 'hi', timestamp: '2026-01-01T00:00:00.000Z' } });
            await outbox.send('m1');
            const { pq, pqInit } = seen[0];
            expect(Object.fromEntries(Object.entries({ pq, pqInit }).filter(([, v]) => v !== undefined))).toEqual(expected);
            if (mode === 'steps') expect(disk.get('m1').frames[0]).toMatchObject({ pq_pub: 'P', pq_ct: 'C', pq_ref: 'R' });
        }
    });
});
