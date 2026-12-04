import { describe, expect, it } from 'vitest';
import { directFileControl, encodeDirectFileControl, decodeDirectFileControl, directFileResumePair } from './direct-file-protocol.js';
import { directRepairRequest, directRepairResponse, directRepairSession, repairToSession, sessionToRepair } from './direct-file-repair-protocol.js';
import { repairFixture } from './scripts/direct-file-repair-fixtures.mjs';
import { alice, bob, uuid, sdp } from './scripts/direct-file-fixtures.mjs';

describe('recipient file recovery protocol', () => {
    it('round trips bounded metadata under a new transfer identity while retaining original completion references', async () => {
        const h = await repairFixture(), request = await h.request(), grant = h.grant(request);
        expect(decodeDirectFileControl(encodeDirectFileControl(request))).toEqual(request);
        expect(encodeDirectFileControl(request)).toMatch(/^\[proxion-direct-file:v3\]/);
        expect(directRepairRequest(h.value, h.receipt, request)).toEqual(request);
        expect(directRepairResponse(request, grant)).toEqual(grant);
        expect(request.transferId).not.toBe(h.value.transferId);
        expect(Object.isFrozen(directFileControl(request).from)).toBe(true);
    });
    it('rejects changed parties, original receipt, prefix, identity, lifetime and schema before creating a session', async () => {
        const h = await repairFixture(), request = await h.request(), grant = h.grant(request);
        for (const patch of [{ originalTransferId: uuid(999) }, { receiptEventId: uuid(999) }, { from: bob, to: alice }, { bytes: 1 }])
            expect(directRepairRequest(h.value, h.receipt, { ...request, ...patch })).toBeNull();
        for (const patch of [{ prefixDigest: 'f'.repeat(64) }, { bytes: 1 }, { from: alice, to: bob }, { expiresAt: grant.expiresAt + 1 }])
            expect(directRepairResponse(request, { ...grant, ...patch })).toBeNull();
        for (const patch of [{ transferId: h.value.transferId, eventId: h.value.transferId }, { attempt: 5 }, { expiresAt: request.expiresAt + 1 },
            { eventId: uuid(999) }, { file: h.value.file }, { data_b64: 'eA==' }, { v: 1 }])
            expect(directFileControl({ ...request, ...patch })).toBeNull();
        expect(decodeDirectFileControl(encodeDirectFileControl(request).replace(':v3]', ':v2]'))).toBeNull();
    });
    it('maps one fresh grant onto the existing resumed data channel without altering original identities', async () => {
        const h = await repairFixture(), request = await h.request(), grant = h.grant(request), pair = directRepairSession(h.value, request, grant);
        expect(directFileResumePair(pair.offer, pair.request, pair.ack)).toBeTruthy();
        expect(pair.offer.from).toEqual(bob); expect(pair.offer.to).toEqual(alice);
        const signal = { v: 2, kind: 'resume-signal', eventId: uuid(300), transferId: pair.offer.transferId, offerEventId: pair.offer.eventId,
            conversationId: pair.offer.conversationId, from: bob, to: alice, createdAt: grant.createdAt, expiresAt: grant.expiresAt,
            sessionId: pair.request.sessionId, resumeEventId: request.eventId, ackEventId: grant.eventId, signal: { kind: 'description', type: 'offer', sdp } };
        const wire = sessionToRepair(request, grant, signal);
        expect(wire).toMatchObject({ kind: 'repair-signal', originalTransferId: h.value.transferId, grantEventId: grant.eventId });
        expect(repairToSession(pair, wire)).toEqual(signal);
        expect(repairToSession(pair, { ...wire, grantEventId: uuid(999) })).toBeNull();
        const complete = { ...wire, kind: 'repair-complete', digest: h.value.file.digest, size: h.value.file.size };
        delete complete.signal;
        expect(sessionToRepair(request, grant, repairToSession(pair, complete))).toEqual(complete);
    });
});
