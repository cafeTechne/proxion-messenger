import { describe, expect, it, vi } from 'vitest';
import {
    ROOM_DIRECT_FILE_PREFIX, roomDirectFileControl, encodeRoomDirectFileControl,
    decodeRoomDirectFileControl, authorizeRoomDirectTransfer, createRoomFanoutScheduler,
} from './room-direct-file.js';
import { DIRECT_STREAM_MAX_BYTES, DIRECT_STREAM_BLOCK_LARGE } from './direct-file-stream.js';
import { ed25519PubToDid } from './callsec.js';
import { alice, bob, now, uuid, sdp } from './scripts/direct-file-fixtures.mjs';

const carol = {
    webId: 'https://pod.example/carol/profile/card#me',
    deviceId: ed25519PubToDid(new Uint8Array(32).fill(3)),
};
const dave = {
    webId: 'https://pod.example/dave/profile/card#me',
    deviceId: ed25519PubToDid(new Uint8Array(32).fill(4)),
};

function makeOffer(over = {}) {
    return roomDirectFileControl({
        v: 1, kind: 'room-offer', roomId: 'room-alpha', eventId: uuid(1), transferId: uuid(2),
        from: alice, createdAt: now, expiresAt: now + 3600000, mode: 'inline',
        file: { name: 'slides.pdf', mime: 'application/pdf', size: 4096, digest: 'a'.repeat(64), kind: 'file', spoiler: false },
        ...over,
    }, { now });
}

describe('Solid room direct-transfer protocol, live membership guard, and fanout scheduler', () => {
    it('validates and round-trips inline and 2 TiB streaming room controls while rejecting DM or malformed payloads', () => {
        const inlineOffer = makeOffer();
        expect(inlineOffer).not.toBeNull();
        const encoded = encodeRoomDirectFileControl(inlineOffer, { now });
        expect(encoded.startsWith(ROOM_DIRECT_FILE_PREFIX)).toBe(true);
        expect(decodeRoomDirectFileControl(encoded, { now })).toEqual(inlineOffer);

        const streamOffer = makeOffer({
            mode: 'stream',
            file: {
                name: 'dataset.zip', mime: 'application/zip', size: DIRECT_STREAM_MAX_BYTES,
                blockSize: DIRECT_STREAM_BLOCK_LARGE, blockCount: 524288, rootDigest: 'b'.repeat(64),
                kind: 'file', spoiler: false,
            },
        });
        expect(streamOffer).not.toBeNull();
        expect(makeOffer({ mode: 'stream' })).toBeNull(); // inline manifest under stream mode rejected

        const sig = roomDirectFileControl({
            v: 1, kind: 'room-signal', roomId: 'room-alpha', eventId: uuid(3), transferId: inlineOffer.transferId,
            offerEventId: inlineOffer.eventId, sessionId: uuid(4), from: alice, to: bob,
            createdAt: now, expiresAt: now + 60000, signal: { kind: 'description', type: 'offer', sdp },
        }, { now });
        expect(sig).not.toBeNull();
    });

    it('requires verified live room membership, matching signer DIDs, and late-join eligibility', () => {
        const offer = makeOffer();
        const signers = new Map([[alice.webId, alice.deviceId], [bob.webId, bob.deviceId], [carol.webId, carol.deviceId]]);
        const baseRoom = {
            roomId: 'room-alpha', verified: true, closed: false, owner: alice.webId,
            members: [bob.webId, carol.webId], historyPolicy: 'from-join',
            joinedAt: new Map([[bob.webId, now - 1000], [carol.webId, now + 5000]]),
        };

        expect(authorizeRoomDirectTransfer({ room: baseRoom, offer, downloader: bob, liveSigners: signers, now })).toEqual({ allowed: true, reason: null });
        // Unverified cached roster is rejected (R551-01).
        expect(authorizeRoomDirectTransfer({ room: { ...baseRoom, verified: false }, offer, downloader: bob, liveSigners: signers, now })).toMatchObject({ allowed: false, reason: 'not_member' });
        // Late joiner under 'from-join' policy is rejected (R551-04).
        expect(authorizeRoomDirectTransfer({ room: baseRoom, offer, downloader: carol, liveSigners: signers, now })).toMatchObject({ allowed: false, reason: 'late_join_ineligible' });
        // Rotated device signer is rejected.
        expect(authorizeRoomDirectTransfer({
            room: baseRoom, offer, downloader: bob,
            liveSigners: new Map([[alice.webId, alice.deviceId], [bob.webId, carol.deviceId]]), now,
        })).toMatchObject({ allowed: false, reason: 'not_member' });
        // Closed room is rejected.
        expect(authorizeRoomDirectTransfer({ room: { ...baseRoom, closed: true }, offer, downloader: bob, liveSigners: signers, now })).toMatchObject({ allowed: false, reason: 'room_closed' });
    });

    it('enforces bounded fanout, round-robin member fairness, isolated per-device receipts, and immediate revocation', () => {
        const offer = makeOffer();
        const allowedMembers = new Set([alice.webId, bob.webId, carol.webId, dave.webId]);
        let roomClosed = false;
        const started = [];
        const aborted = [];

        const scheduler = createRoomFanoutScheduler({
            maxConcurrent: 2,
            maxQueuedPerMember: 2,
            authorize: ({ downloader, revoked }) => {
                if (revoked) return { allowed: false, reason: 'revoked' };
                if (roomClosed) return { allowed: false, reason: 'room_closed' };
                return allowedMembers.has(downloader.webId) ? { allowed: true } : { allowed: false, reason: 'not_member' };
            },
            startSession: ({ request, complete, fail }) => {
                const handle = { request, complete, fail, abort: vi.fn(reason => aborted.push({ who: request.from.webId, reason })) };
                started.push(handle);
                return handle;
            },
        });

        let seq = 10;
        const req = (downloader, sessionId = uuid(seq++)) => ({
            v: 1, kind: 'room-request', roomId: 'room-alpha', eventId: uuid(seq++),
            transferId: offer.transferId, offerEventId: offer.eventId, sessionId,
            from: downloader, to: alice, startBlock: 0, attempt: 1, createdAt: now, expiresAt: now + 60000,
        });

        const bobDev2 = { webId: bob.webId, deviceId: ed25519PubToDid(new Uint8Array(32).fill(9)) };
        const bobDev3 = { webId: bob.webId, deviceId: ed25519PubToDid(new Uint8Array(32).fill(10)) };

        // Start 2 concurrent uploads (Bob dev1 and Carol).
        expect(scheduler.enqueue({ offer, request: req(bob) })).toEqual({ accepted: true, queued: false });
        expect(scheduler.enqueue({ offer, request: req(carol) })).toEqual({ accepted: true, queued: false });
        // Queue 2 more from Bob and 1 from Dave -> round-robin must serve Bob dev2 then Dave before Bob dev3!
        expect(scheduler.enqueue({ offer, request: req(bobDev2) })).toEqual({ accepted: true, queued: true });
        expect(scheduler.enqueue({ offer, request: req(bobDev3) })).toEqual({ accepted: true, queued: true });
        expect(scheduler.enqueue({ offer, request: req(dave) })).toEqual({ accepted: true, queued: true });

        // Complete Bob dev1 -> receipt records ONLY Bob dev1, never Carol or Dave, and launches Bob dev2 next.
        started[0].complete({ integrityDigest: 'a'.repeat(64), size: 4096 });
        expect(scheduler.deliveredDevices(offer.transferId)).toEqual([`${bob.webId}#${bob.deviceId}`]);
        expect(started[2].request.from).toEqual(bobDev2);

        // Complete Carol -> round-robin launches Dave BEFORE Bob's second queued request (bobDev3)!
        started[1].complete({ integrityDigest: 'a'.repeat(64), size: 4096 });
        expect(started[3].request.from).toEqual(dave);

        // Removing Bob immediately aborts active Bob dev2 AND purges queued Bob dev3, leaving Dave untouched!
        allowedMembers.delete(bob.webId);
        scheduler.revokeMember('room-alpha', bob.webId);
        expect(aborted).toEqual([{ who: bob.webId, reason: 'removed' }]);
        expect(scheduler.snapshot()).toEqual({ activeCount: 1, queuedCount: 0 });
        // Bob dev1's and Carol's previously completed receipts remain intact while Dave is still transferring (R551-04).
        expect(scheduler.deliveredDevices(offer.transferId)).toEqual([
            `${bob.webId}#${bob.deviceId}`,
            `${carol.webId}#${carol.deviceId}`,
        ]);

        // Closing the room immediately aborts remaining active upload (Dave).
        roomClosed = true;
        scheduler.closeRoom('room-alpha');
        expect(aborted).toHaveLength(2);
        expect(aborted[1]).toEqual({ who: dave.webId, reason: 'room_closed' });
        expect(scheduler.snapshot()).toEqual({ activeCount: 0, queuedCount: 0 });
    });
});
