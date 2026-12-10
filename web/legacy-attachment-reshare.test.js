import { describe, expect, it, vi } from 'vitest';
import { createRoomAttachments } from './room-attachments.js';
import { prepareDmAttachment, createDmAttachments, dmAssetContainer } from './dm-attachments.js';
import { createLegacyAttachmentReshare } from './legacy-attachment-reshare.js';
import { alice, bob } from './scripts/direct-file-fixtures.mjs';

function makePodFetch() {
    const store = new Map(); // url -> { body, etag }
    let etagSeq = 0;

    async function fetch(url, options = {}) {
        const method = (options.method || 'GET').toUpperCase();
        if (method === 'HEAD') {
            const row = store.get(url);
            if (!row) return new Response('', { status: 404 });
            return new Response('', { status: 200, headers: { ETag: row.etag, 'Content-Length': String(row.body.length) } });
        }
        if (method === 'POST') {
            const slug = options.headers?.Slug || options.headers?.slug || `res-${++etagSeq}.json`;
            const target = url + slug;
            const etag = `"v${++etagSeq}"`;
            store.set(target, { body: String(options.body || ''), etag });
            return new Response('', { status: 201, headers: { Location: target, ETag: etag } });
        }
        if (method === 'PUT') {
            const etag = `"v${++etagSeq}"`;
            store.set(url, { body: String(options.body || ''), etag });
            return new Response('', { status: 201, headers: { ETag: etag } });
        }
        if (method === 'DELETE') {
            const row = store.get(url);
            const ifMatch = options.headers?.['If-Match'] || options.headers?.['if-match'];
            if (!row) return new Response('', { status: 404 });
            if (ifMatch && ifMatch !== row.etag) return new Response('', { status: 412 });
            store.delete(url);
            return new Response(null, { status: 204 });
        }
        const row = store.get(url);
        if (!row) return new Response('', { status: 404 });
        return new Response(row.body, {
            status: 200,
            headers: { 'Content-Type': 'application/json', ETag: row.etag, 'Content-Length': String(row.body.length) },
        });
    }

    return { fetch, store };
}

describe('legacy-attachment-reshare: verified re-share without history rewriting or unconfirmed deletion', () => {
    it('re-shares a legacy pod room attachment over direct transfer, keeps signed message untouched, and gates cleanup behind confirmation', async () => {
        const { fetch, store } = makePodFetch();
        const ownerRoot = 'https://pod.example/alice/';
        const roomId = 'room-legacy';
        const container = `${ownerRoot}proxion/rooms/${roomId}/`;

        const originalBytes = new TextEncoder().encode('Legacy pod-stored room document');
        const roomAssets = createRoomAttachments({ fetch });
        const uploaded = await roomAssets.upload(container, new Blob([originalBytes], { type: 'text/plain' }), {
            id: 'legacy-1',
            name: 'handbook.txt',
            mime: 'text/plain',
            kind: 'file',
            spoiler: false,
        });
        expect(uploaded.ok).toBe(true);

        const signedMsg = Object.freeze({
            message_id: 'msg-legacy-1',
            from_webid: alice.webId,
            content: uploaded.content,
            sender_verified: true,
            proof: 'did:key:zAlice|sig',
        });

        const reshare = createLegacyAttachmentReshare({ fetch, getSelfWebId: () => alice.webId });
        const offeredBlobs = [];
        const offerDirectFile = vi.fn(async (_roomId, blob, meta) => {
            offeredBlobs.push({ bytes: new Uint8Array(await blob.arrayBuffer()), meta });
            return { ok: true, transferId: 'direct-room-1' };
        });

        // 1. Re-share WITHOUT cleanup: pod chunks remain untouched, signed message stays immutable
        const resNoClean = await reshare.reshareRoomAttachment({
            roomId,
            container,
            message: signedMsg,
            offerDirectFile,
            requestCleanup: false,
        });
        expect(resNoClean).toMatchObject({ ok: true, transferId: 'direct-room-1', cleanedChunks: 0, cleanupSkipped: true });
        expect(offeredBlobs[0].bytes).toEqual(originalBytes);
        expect(offeredBlobs[0].meta.name).toBe('handbook.txt');
        const chunkUrl = `${container}asset-legacy-1-0.json`;
        expect(store.has(chunkUrl)).toBe(true);

        // 2. Tamper pod chunk -> SHA-256 verification refuses re-share!
        const goodRow = store.get(chunkUrl);
        const tamperedDoc = JSON.parse(goodRow.body);
        tamperedDoc.data = btoa('X'.repeat(originalBytes.length));
        store.set(chunkUrl, { body: JSON.stringify(tamperedDoc), etag: goodRow.etag });
        const tamperedRes = await reshare.reshareRoomAttachment({
            roomId,
            container,
            message: signedMsg,
            offerDirectFile,
        });
        expect(tamperedRes.ok).toBe(false);
        expect(tamperedRes.reason).toBe('integrity');

        // Restore valid chunk and run separately confirmed cleanup
        store.set(chunkUrl, goodRow);
        const confirmCleanup = vi.fn(async () => true);
        const resCleaned = await reshare.reshareRoomAttachment({
            roomId,
            container,
            message: signedMsg,
            offerDirectFile,
            requestCleanup: true,
            confirmCleanup,
            ownerRoot,
            chunkRows: [{ url: chunkUrl, etag: goodRow.etag }],
        });
        expect(confirmCleanup).toHaveBeenCalledOnce();
        expect(resCleaned).toMatchObject({ ok: true, cleanedChunks: 1, cleanupSkipped: false });
        expect(store.has(chunkUrl)).toBe(false);
        // Original signed message object was never mutated
        expect(signedMsg.content).toBe(uploaded.content);
    });

    it('decrypts, verifies, and re-shares a legacy encrypted pod DM attachment over direct transfer', async () => {
        const { fetch, store } = makePodFetch();
        const container = dmAssetContainer(alice.webId);
        store.set(container, { body: '', etag: '"c1"' });

        const payload = new TextEncoder().encode('Encrypted legacy DM note');
        const prepared = await prepareDmAttachment(new Blob([payload], { type: 'text/plain' }), {
            name: 'secret.txt',
            mime: 'text/plain',
            kind: 'file',
        });
        expect(prepared.ok).toBe(true);

        const dmAssets = createDmAttachments({ fetch, getSelfWebId: () => alice.webId });
        const uploaded = await dmAssets.upload(alice.webId, prepared);
        expect(uploaded.ok).toBe(true);

        const reshare = createLegacyAttachmentReshare({ fetch, getSelfWebId: () => bob.webId });
        let reofferedBytes = null;
        const dmRes = await reshare.reshareDmAttachment({
            peerWebId: alice.webId,
            senderWebId: alice.webId,
            message: Object.freeze({
                message_id: 'dm-legacy-1',
                content: uploaded.content,
                sender_verified: true,
            }),
            sendDirectFile: async (_peer, blob) => {
                reofferedBytes = new Uint8Array(await blob.arrayBuffer());
                return { ok: true, transferId: 'direct-dm-1' };
            },
        });
        expect(dmRes).toEqual({ ok: true, transferId: 'direct-dm-1' });
        expect(reofferedBytes).toEqual(payload);
    });
});
