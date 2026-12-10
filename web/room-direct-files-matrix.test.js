import { describe, expect, it } from 'vitest';
import { ed25519PubToDid } from './callsec.js';
import { createWebCalls } from './webcalls.js';
import { createRoomDirectFileIo } from './room-direct-file-io.js';
import { createRoomDirectFiles } from './room-direct-files.js';
import { DIRECT_FILE_BYTES } from './direct-file-protocol.js';
import { now, uuid, sdp } from './scripts/direct-file-fixtures.mjs';

async function makeActor(name) {
    const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    const did = ed25519PubToDid(rawPub);
    const root = `https://pod.example/${name}/`;
    const webId = `${root}profile/card#me`;
    return { name, root, webId, privKey: kp.privateKey, signerDid: did };
}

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

describe('PLAN_ROUND_551 Solid room direct-transfer acceptance matrix', () => {
    it('covers owner/member send, concurrent voice multiplexing, late join, signer rotation, storage refusal, source loss, and >2 MiB stream resume', async () => {
        const alice = await makeActor('alice'); // owner
        const bob = await makeActor('bob');     // member
        const carol = await makeActor('carol'); // late joiner
        const roomId = 'room-matrix';
        const container = `${alice.root}proxion/rooms/${roomId}/`;

        let rosterMembers = [alice.webId, bob.webId];
        let rosterClosed = false;
        let historyPolicy = 'from-join';
        let joinedAt = { [alice.webId]: now - 100000, [bob.webId]: now - 50000 };

        const signers = new Map([
            [alice.root, { signer: alice.signerDid }],
            [bob.root, { signer: bob.signerDid }],
            [carol.root, { signer: carol.signerDid }],
        ]);
        const inboxes = new Map([[alice.root, []], [bob.root, []], [carol.root, []]]);
        const watchers = new Map();
        const chatLog = [];
        const voiceReceived = [];
        const callEvents = [];

        const makeParticipant = (actor, PC, { commitInlineFile, openStreamSink, prefix } = {}) => {
            let seq = 0;
            const io = createRoomDirectFileIo({
                getSession: () => ({ ready: true, id: `s-${actor.name}`, webId: actor.webId, root: actor.root }),
                getSigner: () => ({ privKey: actor.privKey, signerDid: actor.signerDid }),
                lookupRoom: id => id === roomId ? { roomId, owner: alice.webId, container } : null,
                readRoster: async ({ roomId: id }) => {
                    if (!rosterMembers.includes(actor.webId)) return { ok: false, status: 403 };
                    return {
                        ok: true,
                        roster: {
                            roomId: id, owner: alice.webId, members: [...rosterMembers],
                            closed: rosterClosed, historyPolicy, joinedAt: { ...joinedAt },
                        },
                    };
                },
                fetchPeerSigner: async root => signers.get(root) || null,
                writeChatMessage: async (url, content, owner) => {
                    chatLog.push({ url, content, owner, from_webid: actor.webId, sender_verified: true });
                    return { ok: true };
                },
                sendDrop: async (targetRoot, signed) => {
                    const box = inboxes.get(targetRoot);
                    if (!box) return false;
                    const dropUrl = `${targetRoot}inbox/sig-${++seq}.json`;
                    box.push({ url: dropUrl, signal: signed });
                    queueMicrotask(() => watchers.get(targetRoot)?.());
                    return true;
                },
                now: () => now,
            });

            const controller = createRoomDirectFiles({
                getSelf: io.getSelf,
                getRoom: io.getRoom,
                getLiveSigners: io.getLiveSigners,
                isBlocked: io.isBlocked,
                publishRoomOffer: io.publishRoomOffer,
                sendPeerControl: io.sendPeerControl,
                commitInlineFile,
                openStreamSink,
                PC,
                now: () => now,
                uuid: () => uuid(`${prefix}${++seq}`),
            });
            io.bindController(controller);

            const calls = createWebCalls({
                pod: {
                    podEnsureCallInbox: async () => `${actor.root}inbox/`,
                    podDropSignal: async (targetRoot, sig) => {
                        const box = inboxes.get(targetRoot);
                        if (!box) return false;
                        box.push({ url: `${targetRoot}inbox/v-${++seq}.json`, signal: sig });
                        queueMicrotask(() => watchers.get(targetRoot)?.());
                        return true;
                    },
                    podReadSignals: async () => [...(inboxes.get(actor.root) || [])],
                    podDeleteSignal: async url => {
                        const box = inboxes.get(actor.root) || [];
                        const idx = box.findIndex(e => e.url === url);
                        if (idx >= 0) box.splice(idx, 1);
                    },
                },
                notify: {
                    watchResource: (inboxUrl, cb) => {
                        watchers.set(actor.root, cb);
                        return () => watchers.delete(actor.root);
                    },
                },
                handleEvent: ev => callEvents.push({ to: actor.name, ev }),
                getSelfWebId: () => actor.webId,
                peerPodRoot: wid => `${wid.split('/profile/')[0]}/`,
                isBlocked: () => false,
                // Even if desktop restricts 1:1 ringing to contacts, room file controls still deliver!
                isAllowedCaller: () => false,
                handleRoomSignal: sig => voiceReceived.push({ to: actor.name, sig }),
                handleRoomFileControl: sig => io.receivePeerDrop(sig),
            });
            return { io, controller, calls };
        };

        const makePC = createLinkedRtcWorld();
        let aliceSavedInline = null;
        let refuseAliceStorage = true;
        const streamTarget = new Uint8Array(DIRECT_FILE_BYTES + 65536); // > 2 MiB (3 blocks @ 1 MiB)
        let aliceStreamDone = false;

        const aliceP = makeParticipant(alice, makePC(), {
            prefix: 'a',
            commitInlineFile: async ({ blob }) => {
                if (refuseAliceStorage) return false;
                aliceSavedInline = new Uint8Array(await blob.arrayBuffer());
                return true;
            },
            openStreamSink: async () => ({
                async write(offset, bytes) { streamTarget.set(bytes, offset); },
                async close() { aliceStreamDone = true; },
                async abort() {},
            }),
        });
        const bobP = makeParticipant(bob, makePC(), { prefix: 'b' });
        const carolP = makeParticipant(carol, makePC(), { prefix: 'c' });

        await Promise.all([aliceP.calls.start(), bobP.calls.start(), carolP.calls.start()]);

        // 1. Non-owner member (Bob) offers an inline file while concurrent room_voice signal arrives
        expect((await bobP.io.prepareOffer(roomId)).ok).toBe(true);
        const inlineBytes = new TextEncoder().encode('Member-originated room note');
        const bobOfferRes = await bobP.controller.offerFile(
            roomId,
            new Blob([inlineBytes], { type: 'text/plain' }),
            { name: 'member.txt', mime: 'text/plain' },
        );
        expect(bobOfferRes.ok).toBe(true);

        // Concurrent room_voice packet in the same inbox does not collide with file controls
        inboxes.get(alice.root).push({
            url: `${alice.root}inbox/voice-1.json`,
            signal: { type: 'room_voice', from_webid: bob.webId, room_id: roomId, op: 'voice_invite' },
        });
        await aliceP.calls.drainOnce();
        expect(voiceReceived).toHaveLength(1);
        expect(callEvents).toHaveLength(0); // Never leaked into 1:1 call dispatch!

        // 2. Local storage refusal on Alice withholds receipt, then succeeds on retry
        expect(await aliceP.io.ingestRoomMessage(roomId, chatLog[0])).toBe(true);
        expect((await aliceP.io.prepareDownload(bobOfferRes.offer)).ok).toBe(true);
        await aliceP.controller.requestDownload(bobOfferRes.offer);
        for (let i = 0; i < 30 && aliceP.controller.downloadStatus(bobOfferRes.transferId)?.phase !== 'failed'; i++) {
            await new Promise(r => setTimeout(r, 5));
        }
        expect(aliceP.controller.downloadStatus(bobOfferRes.transferId)?.phase).toBe('failed');
        expect(bobP.controller.deliveredDevices(bobOfferRes.transferId)).toEqual([]);

        refuseAliceStorage = false;
        await aliceP.controller.requestDownload(bobOfferRes.offer);
        for (let i = 0; i < 40 && !aliceSavedInline; i++) {
            await new Promise(r => setTimeout(r, 5));
        }
        expect(aliceSavedInline).toEqual(inlineBytes);
        for (let i = 0; i < 30 && bobP.controller.deliveredDevices(bobOfferRes.transferId).length === 0; i++) {
            await new Promise(r => setTimeout(r, 5));
        }
        expect(bobP.controller.deliveredDevices(bobOfferRes.transferId)).toEqual([`${alice.webId}#${alice.signerDid}`]);

        // 3. Late joiner (Carol) joins AFTER Bob's offer under historyPolicy='from-join' -> ineligible
        rosterMembers = [alice.webId, bob.webId, carol.webId];
        joinedAt[carol.webId] = now + 5000; // joined after offer createdAt (now)
        expect(await carolP.io.ingestRoomMessage(roomId, chatLog[0])).toBe(false);
        await carolP.io.prepareOffer(roomId);
        const lateTry = await carolP.controller.requestDownload(bobOfferRes.offer);
        expect(lateTry).toEqual({ ok: false, reason: 'late_join_ineligible' });

        // 4. > 2 MiB v4 streaming room offer with missing-tail resume (startBlock = 1)
        const streamSrc = new Uint8Array(streamTarget.length);
        streamSrc[0] = 0x50; streamSrc[1] = 0x4b; // 'PK' zip header
        streamSrc[1048576] = 0xaa;
        streamSrc[streamSrc.length - 1] = 0xbb;
        // Pre-populate block 0 on Alice (simulating retained prefix before reload!)
        streamTarget.set(streamSrc.subarray(0, 1048576), 0);

        const streamOfferRes = await bobP.controller.offerFile(
            roomId,
            new Blob([streamSrc], { type: 'application/zip' }),
            { name: 'bundle.zip', mime: 'application/zip' },
        );
        expect(streamOfferRes.ok).toBe(true);
        expect(streamOfferRes.offer.mode).toBe('stream');

        expect(await aliceP.io.ingestRoomMessage(roomId, chatLog[1])).toBe(true);
        const resumeReq = await aliceP.controller.requestDownload(streamOfferRes.offer, { startBlock: 1, attempt: 2 });
        expect(resumeReq.ok).toBe(true);
        for (let i = 0; i < 60 && !aliceStreamDone; i++) {
            await new Promise(r => setTimeout(r, 10));
        }
        expect(aliceStreamDone).toBe(true);
        expect(streamTarget).toEqual(streamSrc);

        // 5. Source loss: sender loses source handle -> downloader receives room-refuse ('declined')
        const orphanOffer = { ...bobOfferRes.offer, transferId: uuid('f9'), eventId: uuid('f8') };
        await bobP.io.prepareOffer(roomId);
        expect(await bobP.controller.receiveControl(orphanOffer, { webId: bob.webId, deviceId: bob.signerDid })).toBe(true);
        expect(await aliceP.io.ingestRoomMessage(roomId, {
            content: `[proxion-room-direct-file:v1]${JSON.stringify(orphanOffer)}`,
            from_webid: bob.webId,
            sender_verified: true,
        })).toBe(true);
        await aliceP.controller.requestDownload(orphanOffer);
        for (let i = 0; i < 30 && aliceP.controller.downloadStatus(orphanOffer.transferId)?.phase !== 'declined'; i++) {
            await new Promise(r => setTimeout(r, 5));
        }
        expect(aliceP.controller.downloadStatus(orphanOffer.transferId)?.phase).toBe('declined');

        // 6. Consent-gated alternate-source failover: Alice (who downloaded Bob's file)
        // does NOT serve automatically, then explicitly opts in via enableSourceServing;
        // Bob goes offline, and Carol (in a 'full' history room) downloads from Alice!
        historyPolicy = 'full';
        joinedAt[carol.webId] = now - 10000;
        expect(await carolP.io.ingestRoomMessage(roomId, chatLog[0])).toBe(true);
        await carolP.io.prepareDownload(bobOfferRes.offer);
        // Without Alice's explicit consent lease, Carol cannot request from Alice
        const noLeaseTry = await carolP.controller.requestDownload(bobOfferRes.offer, {
            sourcePrincipal: { webId: alice.webId, deviceId: alice.signerDid },
        });
        expect(noLeaseTry).toEqual({ ok: false, reason: 'source_missing' });

        // Reject tampered bytes on enableSourceServing
        const badOptIn = await aliceP.controller.enableSourceServing(
            bobOfferRes.transferId,
            new Blob([new Uint8Array([9, 9, 9])], { type: 'text/plain' }),
        );
        expect(badOptIn).toEqual({ ok: false, reason: 'source_changed' });

        // Alice explicitly consents with exact verified bytes and drops 60s lease to Carol
        const optIn = await aliceP.controller.enableSourceServing(
            bobOfferRes.transferId,
            new Blob([aliceSavedInline], { type: 'text/plain' }),
            {
                broadcast: encoded => aliceP.io.sendPeerControl(
                    { webId: carol.webId, deviceId: carol.signerDid },
                    encoded,
                ),
            },
        );
        expect(optIn.ok).toBe(true);
        for (let i = 0; i < 20 && carolP.controller.eligibleSources(bobOfferRes.transferId).length < 2; i++) {
            await new Promise(r => setTimeout(r, 5));
        }
        expect(carolP.controller.eligibleSources(bobOfferRes.transferId)).toContainEqual({
            webId: alice.webId,
            deviceId: alice.signerDid,
        });

        let carolSavedFromAlice = null;
        const carolFailoverP = makeParticipant(carol, makePC(), {
            prefix: 'd',
            commitInlineFile: async ({ blob }) => {
                carolSavedFromAlice = new Uint8Array(await blob.arrayBuffer());
                return true;
            },
        });
        await carolFailoverP.calls.start();
        expect(await carolFailoverP.io.ingestRoomMessage(roomId, chatLog[0])).toBe(true);
        expect((await carolFailoverP.io.prepareDownload(bobOfferRes.offer, {
            sourcePrincipal: { webId: alice.webId, deviceId: alice.signerDid },
        })).ok).toBe(true);
        await carolFailoverP.controller.receiveControl(optIn.encoded, {
            webId: alice.webId,
            deviceId: alice.signerDid,
        });
        const failoverDl = await carolFailoverP.controller.requestDownload(bobOfferRes.offer, {
            sourcePrincipal: { webId: alice.webId, deviceId: alice.signerDid },
        });
        expect(failoverDl.ok).toBe(true);
        for (let i = 0; i < 40 && !carolSavedFromAlice; i++) {
            await new Promise(r => setTimeout(r, 5));
        }
        expect(carolSavedFromAlice).toEqual(inlineBytes);

        // Alice revokes serving consent -> lease cleared
        const optOut = await aliceP.controller.disableSourceServing(bobOfferRes.transferId);
        expect(optOut.ok).toBe(true);
        await carolFailoverP.controller.receiveControl(optOut.encoded, {
            webId: alice.webId,
            deviceId: alice.signerDid,
        });
        expect(carolFailoverP.controller.eligibleSources(bobOfferRes.transferId)).toEqual([
            { webId: bob.webId, deviceId: bob.signerDid },
        ]);
        carolFailoverP.calls.stop();
        carolFailoverP.controller.stop();

        // 7. Device replacement / signer rotation invalidates old sender device offers
        const rotatedBob = await makeActor('bob');
        signers.set(bob.root, { signer: rotatedBob.signerDid });
        const rotatedCheck = await aliceP.io.prepareDownload(bobOfferRes.offer);
        expect(rotatedCheck).toEqual({ ok: false, reason: 'signer_mismatch' });

        aliceP.calls.stop(); bobP.calls.stop(); carolP.calls.stop();
        aliceP.controller.stop(); bobP.controller.stop(); carolP.controller.stop();
    });
});
