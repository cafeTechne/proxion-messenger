import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createRoomDirectFiles } from './room-direct-files.js';
import { createDirectFileStore } from './direct-file-store.js';
import { createRecordSealer } from './applock-vault.js';
import { encryptedStreamDiskSize } from './direct-file-stream.js';
import { makeCommitDisk, sameBytes } from './scripts/stream-disk-fixture.mjs';
import { decodeRoomDirectFileControl, roomDirectFileControl } from './room-direct-file.js';
import { ed25519PubToDid } from './callsec.js';
import { alice, bob, now, uuid, sdp } from './scripts/direct-file-fixtures.mjs';

const carol = {
    webId: 'https://pod.example/carol/profile/card#me',
    deviceId: ed25519PubToDid(new Uint8Array(32).fill(3)),
};

class MockChannel extends EventTarget {
    constructor(label, options = {}) {
        super();
        Object.assign(this, {
            label, protocol: options.protocol || 'proxion-room-file-v1',
            ordered: options.ordered !== false, readyState: 'connecting', bufferedAmount: 0,
        });
    }
    send(data) {
        if (this.readyState !== 'open') throw Error('Channel closed');
        if (this.peer?.readyState === 'open') {
            const ev = new Event('message'); ev.data = data;
            this.peer.onmessage?.(ev);
        }
    }
    close() {
        this.readyState = 'closed';
        if (this.peer && this.peer.readyState !== 'closed') {
            this.peer.readyState = 'closed';
            this.peer.onclose?.(new Event('close'));
        }
    }
}

function createLinkedRtcWorld() {
    const waitingOffers = [];
    return function makePC() {
        return class LinkedPC {
            constructor() { this.sctp = { maxMessageSize: 65536 }; this.closed = false; }
            createDataChannel(label, options) {
                this.dc = new MockChannel(label, options);
                waitingOffers.push(this);
                return this.dc;
            }
            async createOffer() { return { type: 'offer', sdp }; }
            async createAnswer() { return { type: 'answer', sdp }; }
            async setLocalDescription(d) { this.localDescription = d; }
            async setRemoteDescription(d) {
                this.remoteDescription = d;
                if (d.type === 'offer') {
                    const senderPc = waitingOffers.shift();
                    if (senderPc?.dc) {
                        const recvDc = new MockChannel(senderPc.dc.label, { protocol: senderPc.dc.protocol, ordered: true });
                        senderPc.dc.peer = recvDc; recvDc.peer = senderPc.dc;
                        this.dc = recvDc;
                        this.ondatachannel?.({ channel: recvDc });
                    }
                } else if (d.type === 'answer' && this.dc?.peer) {
                    this.dc.readyState = 'open';
                    this.dc.peer.readyState = 'open';
                    queueMicrotask(() => {
                        this.dc?.peer?.onopen?.(new Event('open'));
                        this.dc?.onopen?.(new Event('open'));
                    });
                }
            }
            async addIceCandidate() {}
            async getStats() {
                return new Map([
                    ['t', { id: 't', type: 'transport', selectedCandidatePairId: 'p' }],
                    ['p', { id: 'p', type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r' }],
                    ['l', { id: 'l', type: 'local-candidate', candidateType: 'host' }],
                    ['r', { id: 'r', type: 'remote-candidate', candidateType: 'host' }],
                ]);
            }
            close() { this.closed = true; this.dc?.close(); }
        };
    };
}

const controllers = [];
afterEach(() => controllers.splice(0).forEach(c => c.stop()));

describe('createRoomDirectFiles WebRTC room transfer controller', () => {
    it('transfers both inline and >2 MiB streaming room files to multiple members with isolated per-device receipts and live revocation', async () => {
        const makePC = createLinkedRtcWorld();
        const activeMembers = new Set([alice.webId, bob.webId, carol.webId]);
        const signers = new Map([[alice.webId, alice.deviceId], [bob.webId, bob.deviceId], [carol.webId, carol.deviceId]]);
        const getRoom = roomId => ({ roomId, verified: true, closed: false, owner: alice.webId, members: [...activeMembers] });

        const nodes = new Map();
        const roomBroadcasts = [];
        let idSeq = 1;

        function spawn(principal, extra = {}) {
            const ctrl = createRoomDirectFiles({
                getSelf: () => principal,
                getRoom,
                getLiveSigners: webId => signers.get(webId),
                PC: makePC(),
                now: () => now,
                uuid: () => uuid(idSeq++),
                publishRoomOffer: async (_roomId, text) => {
                    roomBroadcasts.push({ from: principal, text });
                    for (const [webId, peerCtrl] of nodes) {
                        if (webId !== principal.webId) await peerCtrl.receiveControl(text, principal);
                    }
                    return true;
                },
                sendPeerControl: async (to, text) => {
                    const target = nodes.get(to.webId);
                    if (target) queueMicrotask(() => target.receiveControl(text, principal));
                },
                ...extra,
            });
            controllers.push(ctrl);
            nodes.set(principal.webId, ctrl);
            return ctrl;
        }

        const bobInlineSaved = [];
        const carolStreamDisk = [];
        const aliceNode = spawn(alice);
        const bobNode = spawn(bob, {
            commitInlineFile: async ({ blob }) => { bobInlineSaved.push(await blob.text()); return true; },
        });
        const carolNode = spawn(carol, {
            openStreamSink: async ({ offer }) => {
                const buf = new Uint8Array(offer.file.size);
                return {
                    isOpfs: false,
                    async write(offset, bytes) { buf.set(bytes, offset); },
                    async close() { carolStreamDisk.push(buf); },
                    async abort() {},
                };
            },
        });

        // 1. Inline file offer from Alice downloaded by Bob; Carol has not downloaded it -> receipt lists ONLY Bob!
        const inlineRes = await aliceNode.offerFile('room-1', new Blob(['hello solid room'], { type: 'text/plain' }), { name: 'note.txt', mime: 'text/plain' });
        expect(inlineRes.ok).toBe(true);
        expect((await bobNode.requestDownload(inlineRes.offer)).ok).toBe(true);
        await vi.waitFor(() => expect(bobNode.downloadStatus(inlineRes.transferId)?.phase).toBe('saved'));
        await vi.waitFor(() => expect(aliceNode.deliveredDevices(inlineRes.transferId)).toEqual([`${bob.webId}#${bob.deviceId}`]));
        expect(bobInlineSaved).toEqual(['hello solid room']);

        // 2. >2 MiB streaming file offer from Alice downloaded by Carol to disk sink!
        const bigBytes = new Uint8Array(2 * 1024 * 1024 + 8192);
        for (let i = 0; i < bigBytes.length; i++) bigBytes[i] = (i * 7 + 1) & 0xff;
        const streamRes = await aliceNode.offerFile('room-1', new Blob([bigBytes], { type: 'application/zip' }), { name: 'release.zip', mime: 'application/zip' });
        expect(streamRes.ok).toBe(true);
        expect(streamRes.offer.mode).toBe('stream');
        expect((await carolNode.requestDownload(streamRes.offer)).ok).toBe(true);
        await vi.waitFor(() => expect(carolNode.downloadStatus(streamRes.transferId)?.phase).toBe('saved'), { timeout: 4000 });
        await vi.waitFor(() => expect(aliceNode.deliveredDevices(streamRes.transferId)).toEqual([`${carol.webId}#${carol.deviceId}`]));
        expect(carolStreamDisk[0]).toEqual(bigBytes);

        // 3. Removing Bob revokes future downloads from Bob while keeping Bob's earlier saved file intact!
        activeMembers.delete(bob.webId);
        aliceNode.revokeMember('room-1', bob.webId);
        expect((await bobNode.requestDownload(streamRes.offer)).reason).toBe('not_member');
        expect(bobInlineSaved).toEqual(['hello solid room']);
    });

    function roomWorld() {
        const makePC = createLinkedRtcWorld();
        const members = [alice.webId, carol.webId];
        const signers = new Map([[alice.webId, alice.deviceId], [carol.webId, carol.deviceId]]);
        const nodes = new Map();
        const requests = [];
        let idSeq = 500, offerText = null;
        const spawn = (principal, extra = {}) => {
            const ctrl = createRoomDirectFiles({
                getSelf: () => principal,
                getRoom: roomId => ({ roomId, verified: true, closed: false, owner: alice.webId, members }),
                getLiveSigners: webId => signers.get(webId),
                PC: makePC(), now: () => now, uuid: () => uuid(idSeq++),
                publishRoomOffer: async (_roomId, text) => {
                    offerText = text;
                    for (const [webId, peer] of nodes) if (webId !== principal.webId) await peer.receiveControl(text, principal);
                    return true;
                },
                sendPeerControl: async (to, text) => {
                    const decoded = decodeRoomDirectFileControl(text, { now });
                    if (decoded?.kind === 'room-request') requests.push(decoded.startBlock);
                    const target = nodes.get(to.webId);
                    if (target) queueMicrotask(() => target.receiveControl(text, principal));
                },
                ...extra,
            });
            controllers.push(ctrl);
            nodes.set(principal.webId, ctrl);
            return ctrl;
        };
        return { spawn, requests, offerText: () => offerText };
    }

    const MiB = 1024 * 1024;
    const bigFile = () => {
        const bytes = new Uint8Array(3 * MiB + 4096);
        for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 13 + 5) & 0xff;
        return bytes;
    };

    // Origin private storage, as far as the default sink and reads use it.
    function memoryStorage() {
        const files = new Map();
        const handle = name => ({
            getFile: async () => new Blob([files.get(name)]),
            async createWritable({ keepExistingData = false } = {}) {
                let data = keepExistingData ? files.get(name).slice() : new Uint8Array(0), at = 0;
                return {
                    async seek(offset) { at = offset; },
                    async write(bytes) {
                        const next = new Uint8Array(Math.max(data.length, at + bytes.byteLength));
                        next.set(data); next.set(bytes, at); data = next; at += bytes.byteLength;
                    },
                    async close() { files.set(name, data); },
                    async abort() {},
                };
            },
        });
        const root = {
            async getFileHandle(name, { create = false } = {}) {
                if (!files.has(name)) {
                    if (!create) throw Object.assign(Error('missing'), { name: 'NotFoundError' });
                    files.set(name, new Uint8Array(0));
                }
                return handle(name);
            },
            async removeEntry(name) { files.delete(name); },
        };
        return { files, storage: { getDirectory: async () => root, estimate: async () => ({ quota: 1024 * MiB, usage: 0 }), persisted: async () => true, persist: async () => true } };
    }

    it('keeps and hands over a saved room file that is encrypted on disk', async () => {
        const opfs = memoryStorage();
        vi.stubGlobal('navigator', { storage: opfs.storage });
        try {
            const store = createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange });
            store.streams.setSealer(await createRecordSealer(new Uint8Array(32).fill(7)));
            const bytes = bigFile(), world = roomWorld();
            const aliceNode = world.spawn(alice), carolNode = world.spawn(carol, { streamCursors: store.streams });
            const { offer } = await aliceNode.offerFile('room-r', new Blob([bytes], { type: 'application/zip' }), { name: 'big.zip', mime: 'application/zip' });
            expect((await carolNode.requestDownload(offer)).ok).toBe(true);
            await vi.waitFor(() => expect(carolNode.downloadStatus(offer.transferId)?.phase).toBe('saved'), { timeout: 8000 });
            expect(opfs.files.get(offer.transferId).length).toBe(encryptedStreamDiskSize(bytes.length));

            const reloaded = world.spawn(carol, { streamCursors: store.streams });
            await reloaded.receiveControl(world.offerText(), alice);
            await vi.waitFor(() => expect(reloaded.list('room-r')[0]).toMatchObject({ phase: 'saved', savedOnDevice: true }));
            const saved = await reloaded.readReceived(offer.transferId);
            expect(sameBytes(new Uint8Array(await saved.arrayBuffer()), bytes)).toBe(true);
            expect(opfs.files.has(offer.transferId)).toBe(true);
        } finally { vi.unstubAllGlobals(); }
    });

    async function interruptAfterTwoBlocks(world, store, disk, bytes) {
        const aliceNode = world.spawn(alice);
        const carolNode = world.spawn(carol, { openStreamSink: async () => disk.open(), streamCursors: store.streams });
        const res = await aliceNode.offerFile('room-r', new Blob([bytes], { type: 'application/zip' }), { name: 'big.zip', mime: 'application/zip' });
        expect(res.offer.mode).toBe('stream');
        const hold = disk.holdAt(2 * MiB);
        expect((await carolNode.requestDownload(res.offer)).ok).toBe(true);
        await hold.hit;
        await vi.waitFor(async () => expect((await store.streams.load({ offer: res.offer, self: carol }))?.nextBlock).toBe(2));
        carolNode.stop(); // connection lost: verified blocks are committed, cursor kept
        hold.release();
        return { aliceNode, offer: res.offer };
    }

    it('resumes an interrupted >2 MiB room download from its stored block cursor after a reload', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange });
        const bytes = bigFile();
        const disk = makeCommitDisk(bytes.length);
        const world = roomWorld();
        const { offer } = await interruptAfterTwoBlocks(world, store, disk, bytes);
        expect(disk.writes).toEqual([0, MiB]);
        expect(disk.bytes.length).toBe(2 * MiB);

        // Reloaded page: a fresh controller sharing only IndexedDB and the disk.
        const openStoredFile = async () => new Blob([disk.bytes]);
        const reloaded = world.spawn(carol, { openStreamSink: async () => disk.open(), streamCursors: store.streams, openStoredFile });
        expect(await reloaded.receiveControl(world.offerText(), alice)).toBe(true);
        await vi.waitFor(() => expect(reloaded.list('room-r')[0]).toMatchObject({ phase: 'interrupted', bytes: 2 * MiB, savedOnDevice: false }));
        const hold = disk.holdAt(2 * MiB);
        expect((await reloaded.requestDownload(offer)).ok).toBe(true);
        expect(reloaded.downloadStatus(offer.transferId)?.bytes).toBe(2 * MiB); // resumed offset, not 0
        await hold.hit; hold.release();
        await vi.waitFor(() => expect(reloaded.downloadStatus(offer.transferId)?.phase).toBe('saved'), { timeout: 4000 });
        expect(world.requests).toEqual([0, 2]);
        expect(disk.writes).toEqual([0, MiB, 2 * MiB, 3 * MiB]); // verified prefix never re-sent
        expect(sameBytes(disk.bytes, bytes)).toBe(true);
        expect(await store.streams.load({ offer, self: carol })).toMatchObject({ completed: true });
        expect(reloaded.list('room-r')[0]).toMatchObject({ phase: 'saved', savedOnDevice: true });

        // A second reload still knows the file is saved and can hand it over.
        const again = world.spawn(carol, { streamCursors: store.streams, openStoredFile });
        await again.receiveControl(world.offerText(), alice);
        await vi.waitFor(() => expect(again.list('room-r')[0]).toMatchObject({ phase: 'saved', savedOnDevice: true, bytes: bytes.length }));
        const saved = await again.readReceived(offer.transferId);
        expect(sameBytes(new Uint8Array(await saved.arrayBuffer()), bytes)).toBe(true);
        again.closeRoom('room-r'); // leaving keeps the saved marker
        await new Promise(r => setTimeout(r, 20));
        expect(await store.streams.load({ offer, self: carol })).toMatchObject({ completed: true });
        const missing = world.spawn(carol, { streamCursors: store.streams, openStoredFile: async () => new Blob([bytes.subarray(0, 10)]) });
        await missing.receiveControl(world.offerText(), alice);
        await vi.waitFor(() => expect(missing.list('room-r')[0]?.savedOnDevice).toBe(true));
        expect(await missing.readReceived(offer.transferId)).toBeNull(); // truncated copy is refused

        // Removing the saved copy deletes the file and marker; the offer can be fetched again.
        const removed = [];
        const remover = world.spawn(carol, { streamCursors: store.streams, openStoredFile, removeStoredFile: async value => { removed.push(value.transferId); } });
        await remover.receiveControl(world.offerText(), alice);
        await vi.waitFor(() => expect(remover.list('room-r')[0]?.savedOnDevice).toBe(true));
        expect(await remover.removeReceived(offer.transferId)).toEqual({ ok: true });
        expect(removed).toEqual([offer.transferId]);
        expect(await store.streams.load({ offer, self: carol })).toBeNull();
        expect(remover.list('room-r')[0]).toMatchObject({ phase: 'offered', savedOnDevice: false });
        expect(await remover.removeReceived(offer.transferId)).toEqual({ ok: false, reason: 'unavailable' });
    });

    it('seals room transfers between members that advertise post-quantum protection, and refuses a downgrade', async () => {
        const world = roomWorld();
        const aliceNode = world.spawn(alice, { pqPeer: () => true });
        const disk = [];
        const carolNode = world.spawn(carol, { pqPeer: () => true, openStreamSink: async ({ offer }) => {
            const buf = new Uint8Array(offer.file.size);
            return { isOpfs: false, async write(offset, bytes) { buf.set(bytes, offset); }, async close() { disk.push(buf); }, async abort() {} };
        } });
        const bytes = bigFile();
        const { offer } = await aliceNode.offerFile('room-pq', new Blob([bytes]), { name: 'pq.zip', mime: 'application/zip' });
        expect((await carolNode.requestDownload(offer)).ok).toBe(true);
        await vi.waitFor(() => expect(carolNode.downloadStatus(offer.transferId)?.phase).toBe('saved'), { timeout: 8000 });
        expect(carolNode.downloadStatus(offer.transferId).quantumSafe).toBe(true);
        expect(sameBytes(disk[0], bytes)).toBe(true);

        // A provider that does not seal, towards a downloader that knows it should: refused.
        const downgrade = roomWorld();
        const plainAlice = downgrade.spawn(alice, { pqPeer: () => false });
        const strictCarol = downgrade.spawn(carol, { pqPeer: () => true, commitInlineFile: async () => true });
        const small = await plainAlice.offerFile('room-pq2', new Blob(['tiny']), { name: 't.txt', mime: 'text/plain' });
        expect((await strictCarol.requestDownload(small.offer)).ok).toBe(true);
        await vi.waitFor(() => expect(strictCarol.downloadStatus(small.transferId)?.phase).toBe('failed'));
    });

    it('drops a saved marker whose file the browser cleared or cut short', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange });
        const world = roomWorld();
        const res = await world.spawn(alice).offerFile('room-r', new Blob([bigFile()]), { name: 'big.zip', mime: 'application/zip' });
        const offer = res.offer;
        const markSaved = async () => {
            await store.streams.begin({ offer, self: carol, sessionId: uuid() });
            const row = await store.streams.load({ offer, self: carol });
            await store.streams.complete({ offer, self: carol, sessionId: row.sessionId });
        };
        await markSaved();

        const present = world.spawn(carol, { streamCursors: store.streams, checkStoredFile: async () => 'present' });
        await present.receiveControl(world.offerText(), alice);
        await vi.waitFor(() => expect(present.list('room-r')[0]?.savedOnDevice).toBe(true));

        const removed = [];
        const cleared = world.spawn(carol, { streamCursors: store.streams, checkStoredFile: async () => 'missing', removeStoredFile: async value => { removed.push(value.transferId); } });
        await cleared.receiveControl(world.offerText(), alice);
        await vi.waitFor(async () => expect(await store.streams.load({ offer, self: carol })).toBeNull());
        expect(cleared.list('room-r')[0]).toMatchObject({ phase: 'offered', savedOnDevice: false });
        expect(removed).toEqual([]); // nothing on disk to remove

        await markSaved();
        const damaged = world.spawn(carol, { streamCursors: store.streams, checkStoredFile: async () => 'damaged', removeStoredFile: async value => { removed.push(value.transferId); } });
        await damaged.receiveControl(world.offerText(), alice);
        await vi.waitFor(async () => expect(await store.streams.load({ offer, self: carol })).toBeNull());
        expect(removed).toEqual([offer.transferId]);

        // OPFS unusable for a moment: the marker is kept, not thrown away.
        await markSaved();
        const flaky = world.spawn(carol, { streamCursors: store.streams, checkStoredFile: async () => { throw Error('busy'); } });
        await flaky.receiveControl(world.offerText(), alice);
        await vi.waitFor(() => expect(flaky.list('room-r')[0]?.savedOnDevice).toBe(true));

        // Save finds the file gone after the page loaded: the row stops claiming it.
        let state = 'present';
        const later = world.spawn(carol, { streamCursors: store.streams, checkStoredFile: async () => state, openStoredFile: async () => { throw Object.assign(Error('gone'), { name: 'NotFoundError' }); } });
        await later.receiveControl(world.offerText(), alice);
        await vi.waitFor(() => expect(later.list('room-r')[0]?.savedOnDevice).toBe(true));
        state = 'missing';
        expect(await later.readReceived(offer.transferId)).toBeNull();
        expect(later.list('room-r')[0]).toMatchObject({ savedOnDevice: false });
        expect(await store.streams.load({ offer, self: carol })).toBeNull();
    });

    it('cancels one room download without touching other stored progress', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange });
        const bytes = bigFile();
        const world = roomWorld();
        const { offer } = await interruptAfterTwoBlocks(world, store, makeCommitDisk(bytes.length), bytes);
        const other = { ...offer, transferId: uuid(4242), eventId: uuid(4243) };
        await store.streams.begin({ offer: other, self: carol, sessionId: uuid(4244) });
        const reloaded = world.spawn(carol, { streamCursors: store.streams });
        await reloaded.receiveControl(world.offerText(), alice);
        await vi.waitFor(() => expect(reloaded.list('room-r')[0]?.phase).toBe('interrupted'));
        expect(await reloaded.cancelDownload(offer.transferId)).toEqual({ ok: true });
        expect(await store.streams.load({ offer, self: carol })).toBeNull();
        expect(await store.streams.load({ offer: other, self: carol })).not.toBeNull();
        expect(reloaded.list('room-r')[0].phase).toBe('offered');
    });

    it('clips a stored cursor to the prefix that verifies on disk', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange });
        const bytes = bigFile();
        const disk = makeCommitDisk(bytes.length);
        const world = roomWorld();
        const { offer } = await interruptAfterTwoBlocks(world, store, disk, bytes);
        disk.corrupt(MiB + 17); // block 1 damaged after the cursor recorded it

        const reloaded = world.spawn(carol, { openStreamSink: async () => disk.open(), streamCursors: store.streams });
        await reloaded.receiveControl(world.offerText(), alice);
        expect((await reloaded.requestDownload(offer)).ok).toBe(true);
        await vi.waitFor(() => expect(reloaded.downloadStatus(offer.transferId)?.phase).toBe('saved'), { timeout: 4000 });
        expect(world.requests).toEqual([0, 1]);
        expect(sameBytes(disk.bytes, bytes)).toBe(true);
    });

    it('drops a stored room cursor on revocation and room closure', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange });
        const bytes = bigFile();
        const world = roomWorld();
        const { offer } = await interruptAfterTwoBlocks(world, store, makeCommitDisk(bytes.length), bytes);
        const reloaded = world.spawn(carol, { streamCursors: store.streams });
        await reloaded.receiveControl(world.offerText(), alice);
        reloaded.closeRoom('room-r');
        await vi.waitFor(async () => expect(await store.streams.load({ offer, self: carol })).toBeNull());

        const secondWorld = roomWorld();
        const second = await interruptAfterTwoBlocks(secondWorld, store, makeCommitDisk(bytes.length), bytes);
        const again = secondWorld.spawn(carol, { streamCursors: store.streams });
        await again.receiveControl(secondWorld.offerText(), alice);
        expect(await store.streams.load({ offer: second.offer, self: carol })).not.toBeNull();
        const revoke = roomDirectFileControl({
            v: 1, kind: 'room-revoke', eventId: uuid(990), createdAt: now, expiresAt: now + 60000, from: alice,
            roomId: 'room-r', transferId: second.offer.transferId, offerEventId: second.offer.eventId, reason: 'cancelled',
        }, { now });
        expect(await again.receiveControl(revoke, alice)).toBe(true);
        expect(await store.streams.load({ offer: second.offer, self: carol })).toBeNull();
    });

    it('lets a reloaded sender re-attach its original large file and serve it again', async () => {
        const bytes = bigFile();
        const world = roomWorld();
        const aliceNode = world.spawn(alice);
        const res = await aliceNode.offerFile('room-r', new Blob([bytes], { type: 'application/zip' }), { name: 'big.zip', mime: 'application/zip' });
        aliceNode.stop();
        const reloadedAlice = world.spawn(alice);
        expect(await reloadedAlice.receiveControl(world.offerText(), alice)).toBe(true);
        expect(reloadedAlice.list('room-r')[0]).toMatchObject({ role: 'sender', phase: 'source-missing' });
        const changed = bytes.slice(); changed[5] ^= 1;
        expect(await reloadedAlice.reattachSource(res.transferId, new Blob([changed]))).toEqual({ ok: false, reason: 'source_changed' });
        expect(await reloadedAlice.reattachSource(res.transferId, new Blob([bytes]))).toEqual({ ok: true });
        expect(reloadedAlice.list('room-r')[0].phase).toBe('serving');

        const disk = makeCommitDisk(bytes.length);
        const carolNode = world.spawn(carol, { openStreamSink: async () => disk.open() });
        await carolNode.receiveControl(world.offerText(), alice);
        expect(await carolNode.reattachSource(res.transferId, new Blob([bytes]))).toEqual({ ok: false, reason: 'unavailable' });
        expect((await carolNode.requestDownload(res.offer)).ok).toBe(true);
        await vi.waitFor(() => expect(carolNode.downloadStatus(res.transferId)?.phase).toBe('saved'), { timeout: 4000 });
        expect(sameBytes(disk.bytes, bytes)).toBe(true);
    });

    it('refuses a room stream download it cannot track instead of writing an unmarked file', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange });
        const bytes = bigFile();
        const world = roomWorld();
        const aliceNode = world.spawn(alice);
        const res = await aliceNode.offerFile('room-r', new Blob([bytes], { type: 'application/zip' }), { name: 'big.zip', mime: 'application/zip' });
        for (let n = 0; n < 16; n++) {
            await store.streams.begin({ offer: { ...res.offer, roomId: `room-full-${n}`, transferId: uuid(5000 + n) }, self: carol, sessionId: uuid(5100 + n) });
        }
        const opened = [];
        const carolNode = world.spawn(carol, { streamCursors: store.streams, openStreamSink: async () => { const sink = makeCommitDisk(bytes.length).open(); opened.push(sink); return sink; } });
        await carolNode.receiveControl(world.offerText(), alice);
        expect(await carolNode.requestDownload(res.offer)).toEqual({ ok: false, reason: 'checkpoint_full' });
        expect(world.requests).toEqual([]);
        expect(opened).toHaveLength(1);
    });
});

describe('room copies shared by members', () => {
    const dan = { webId: 'https://pod.example/dan/profile/card#me', deviceId: ed25519PubToDid(new Uint8Array(32).fill(4)) };
    function sharingWorld() {
        const makePC = createLinkedRtcWorld();
        const members = [alice.webId, bob.webId, carol.webId, dan.webId];
        const signers = new Map([alice, bob, carol, dan].map(p => [p.webId, p.deviceId]));
        const nodes = new Map(), sent = [], offline = new Set(), blocked = new Map();
        let idSeq = 900, clock = now;
        const spawn = (principal, extra = {}) => {
            const ctrl = createRoomDirectFiles({
                getSelf: () => principal,
                getRoom: roomId => ({ roomId, verified: true, closed: false, owner: alice.webId, members }),
                getLiveSigners: webId => signers.get(webId),
                isBlocked: webId => blocked.get(principal.webId)?.has(webId) === true,
                PC: makePC(), now: () => clock, uuid: () => uuid(idSeq++),
                publishRoomOffer: async (_roomId, text) => {
                    for (const [webId, peer] of nodes) if (webId !== principal.webId) await peer.receiveControl(text, principal);
                    return true;
                },
                sendPeerControl: async (to, text) => {
                    const decoded = decodeRoomDirectFileControl(text, { now: clock });
                    sent.push({ from: principal.webId, to: to.webId, kind: decoded?.kind });
                    if (offline.has(to.webId)) return;
                    const target = nodes.get(to.webId);
                    if (target) queueMicrotask(() => target.receiveControl(text, principal));
                },
                commitInlineFile: async () => true,
                ...extra,
            });
            controllers.push(ctrl);
            nodes.set(principal.webId, ctrl);
            return ctrl;
        };
        return { spawn, sent, offline, blocked, advance: ms => { clock += ms; } };
    }
    const kinds = (sent, kind) => sent.filter(item => item.kind === kind);

    it('finds a member who shares a copy when the sender is offline, and only that member answers', async () => {
        const w = sharingWorld();
        const aliceNode = w.spawn(alice), bobNode = w.spawn(bob), carolNode = w.spawn(carol), danNode = w.spawn(dan);
        const blob = new Blob(['shared room bytes'], { type: 'text/plain' });
        const { offer } = await aliceNode.offerFile('room-s', blob, { name: 'notes.txt', mime: 'text/plain' });
        expect((await bobNode.requestDownload(offer)).ok).toBe(true);
        await vi.waitFor(() => expect(bobNode.downloadStatus(offer.transferId)?.phase).toBe('saved'));
        expect(await bobNode.shareCopy(offer.transferId, new Blob(['not the same bytes']))).toMatchObject({ ok: false, reason: 'source_changed' });
        expect(await bobNode.shareCopy(offer.transferId, blob)).toMatchObject({ ok: true });
        expect(bobNode.list('room-s')[0]).toMatchObject({ sharing: true });
        expect(kinds(w.sent, 'room-source-lease')).toEqual([]); // sharing announces nothing

        w.offline.add(alice.webId);
        expect((await carolNode.requestDownload(offer)).ok).toBe(true);
        expect(carolNode.list('room-s')[0].phase).toBe('requesting');
        expect(await carolNode.findSources(offer.transferId)).toEqual({ ok: true, asked: 2 });
        expect(kinds(w.sent, 'room-source-query').map(item => item.to).sort()).toEqual([bob.webId, dan.webId].sort());
        await vi.waitFor(() => expect(carolNode.downloadStatus(offer.transferId)?.phase).toBe('saved'));
        expect(kinds(w.sent, 'room-source-lease')).toEqual([{ from: bob.webId, to: carol.webId, kind: 'room-source-lease' }]);
        expect(kinds(w.sent, 'room-request').at(-1)).toMatchObject({ from: carol.webId, to: bob.webId });
        expect(await carolNode.findSources(offer.transferId)).toMatchObject({ ok: false, reason: 'unavailable' }); // already saved
        expect(danNode.list('room-s')[0].sharing).toBe(false);
    });

    it('keeps blocked members and expired or stopped shares silent, and limits how often a member asks', async () => {
        const w = sharingWorld();
        const aliceNode = w.spawn(alice), bobNode = w.spawn(bob), carolNode = w.spawn(carol);
        w.spawn(dan);
        const blob = new Blob(['quiet copy'], { type: 'text/plain' });
        const { offer } = await aliceNode.offerFile('room-q', blob, { name: 'q.txt', mime: 'text/plain' });
        await bobNode.requestDownload(offer);
        await vi.waitFor(() => expect(bobNode.downloadStatus(offer.transferId)?.phase).toBe('saved'));
        await bobNode.shareCopy(offer.transferId, blob);
        w.offline.add(alice.webId);

        w.blocked.set(bob.webId, new Set([carol.webId]));
        await carolNode.findSources(offer.transferId);
        expect(await carolNode.findSources(offer.transferId)).toEqual({ ok: false, reason: 'find_source_wait' });
        await new Promise(r => setTimeout(r, 20));
        expect(kinds(w.sent, 'room-source-lease')).toEqual([]);

        // Carol blocks Dan: Dan is never asked.
        w.blocked.set(bob.webId, new Set());
        w.blocked.set(carol.webId, new Set([dan.webId]));
        w.advance(121000);
        await bobNode.stopSharing(offer.transferId);
        expect(await carolNode.findSources(offer.transferId)).toEqual({ ok: true, asked: 1 });
        await new Promise(r => setTimeout(r, 20));
        expect(kinds(w.sent, 'room-source-lease')).toEqual([]); // stopped sharing stays silent

        await bobNode.shareCopy(offer.transferId, blob);
        w.advance(31 * 60000); // the 30-minute share has lapsed
        expect(bobNode.list('room-q')[0].sharing).toBe(false);
        await carolNode.findSources(offer.transferId);
        await new Promise(r => setTimeout(r, 20));
        expect(kinds(w.sent, 'room-source-lease')).toEqual([]);

        // Leaving the room ends sharing.
        w.advance(121000);
        await bobNode.shareCopy(offer.transferId, blob);
        bobNode.revokeMember('room-q', bob.webId);
        await new Promise(r => setTimeout(r, 0));
        expect(bobNode.list('room-q')[0].sharing).toBe(false);
    });
});

describe('room file transfer route', () => {
    it('refuses a download when only a relay is allowed and none is configured, and follows later route changes', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange });
        const ctrl = createRoomDirectFiles({
            getSelf: () => carol, getRoom: roomId => ({ roomId, verified: true, closed: false, owner: alice.webId, members: [alice.webId, carol.webId] }),
            getLiveSigners: webId => (webId === alice.webId ? alice : carol).deviceId, publishRoomOffer: async () => true, sendPeerControl: async () => {},
            streamCursors: store.streams, now: () => now, uuid: () => uuid(990),
            rtcConfiguration: { iceServers: [], iceTransportPolicy: 'relay' }, allowRelay: true,
        });
        controllers.push(ctrl);
        const offer = { v: 1, kind: 'room-offer', roomId: 'room-r', eventId: uuid(991), transferId: uuid(992), from: alice, createdAt: now, expiresAt: now + 3600000, mode: 'inline',
            file: { name: 'a.txt', mime: 'text/plain', size: 4, digest: 'a'.repeat(64), kind: 'file', spoiler: false } };
        expect(await ctrl.requestDownload(offer)).toEqual({ ok: false, reason: 'relay_required' });
        ctrl.setRoute({ rtcConfiguration: undefined, allowRelay: false });
        // Now the route allows a connection, so it gets as far as creating one.
        await expect(ctrl.requestDownload(offer)).rejects.toThrow(/PC is not a constructor/);
    });
});

describe('lease timing', () => {
    it('builds a lease even when the clock ticks between computing its end and stamping it', async () => {
        let clock = now;
        const store = createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange });
        const ctrl = createRoomDirectFiles({
            getSelf: () => alice, getRoom: roomId => ({ roomId, verified: true, closed: false, owner: alice.webId, members: [alice.webId, carol.webId] }),
            getLiveSigners: webId => (webId === alice.webId ? alice : carol).deviceId, publishRoomOffer: async () => true, sendPeerControl: async () => {},
            streamCursors: store.streams, now: () => clock++, uuid: () => uuid(1990 + Math.floor(Math.random() * 1000)),
        });
        controllers.push(ctrl);
        const { offer } = await ctrl.offerFile('room-t', new Blob(['tick']), { name: 't.txt', mime: 'text/plain' });
        expect((await ctrl.disableSourceServing(offer.transferId)).ok).toBe(true);
        expect((await ctrl.enableSourceServing(offer.transferId, new Blob(['tick']))).ok).toBe(true);
    });

    it('prunes expired room offers and sets paddedSize + salted commitment', async () => {
        let clock = now;
        const ctrl = createRoomDirectFiles({
            getSelf: () => alice, getRoom: roomId => ({ roomId, verified: true, closed: false, owner: alice.webId, members: [alice.webId, carol.webId] }),
            getLiveSigners: webId => (webId === alice.webId ? alice : carol).deviceId, publishRoomOffer: async () => true, sendPeerControl: async () => {},
            now: () => clock, uuid: () => uuid(2990 + Math.floor(Math.random() * 1000)),
        });
        controllers.push(ctrl);
        const { offer } = await ctrl.offerFile('room-exp', new Blob(['hello']), { name: 'e.txt', mime: 'text/plain' });
        expect(offer.paddedSize).toBe(1024);
        expect(offer.offerSalt).toMatch(/^[a-f0-9]{64}$/);
        expect(offer.offerCommitment).toMatch(/^[a-f0-9]{64}$/);
        expect(ctrl.list('room-exp')).toHaveLength(1);
        expect(ctrl.pruneExpired()).toBe(0);
        clock = offer.expiresAt + 1;
        expect(ctrl.pruneExpired()).toBe(1);
        expect(ctrl.list('room-exp')).toHaveLength(0);
    });
});
