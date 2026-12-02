import { describe, expect, it, vi } from 'vitest';
import { createWebDm } from './webdm.js';
import { alice, bob, offer, now } from './scripts/direct-file-fixtures.mjs';
import { encodeDirectFileControl } from './direct-file-protocol.js';

async function fixture() {
    const value = await offer(), text = encodeDirectFileControl(value, { now }), trace = [], ledger = new Set();
    const envelope = { from_webid: alice.webId, message_id: value.eventId, content: 'encrypted-control', e2e: true,
        nonce: 'nonce', ratchet_pub: 'ratchet', signer: alice.deviceId, sig: 'test-verifier' };
    const pod = { podReadDmDrops: vi.fn(async () => [{ url: 'drop', envelope }]),
        podDeleteDmDrop: vi.fn(async () => { trace.push('delete'); return true; }), podEnsureDmInbox: vi.fn(async () => 'inbox'),
        podDropDm: vi.fn(async () => true) };
    const receipts = { has: vi.fn(async (_scope, id) => ledger.has(id)), hasSpace: vi.fn(async () => true),
        remember: vi.fn(async (_scope, id) => { trace.push('receipt'); ledger.add(id); return true; }), acknowledge: vi.fn(async () => true) };
    const e2e = { ratchetDecrypt: vi.fn(async () => text), finishDmReceive: vi.fn(async () => { trace.push('finish'); return true; }), cachePeerPub: vi.fn() };
    const handleEvent = vi.fn(), persistMessage = vi.fn(async () => true), verifySender = vi.fn(async () => true);
    const handlers = { persist: vi.fn(async () => { trace.push('persist'); return true; }),
        ready: vi.fn(async () => { trace.push('ready'); return true; }), recovered: vi.fn(async () => { trace.push('recovered'); return true; }) };
    const dm = createWebDm({ pod, e2e, receipts, handleEvent, persistMessage, verifySender,
        getSelfWebId: () => bob.webId, getMyDeviceId: () => bob.deviceId });
    dm.setControlHandlers(handlers);
    return { dm, pod, e2e, receipts, envelope, handlers, handleEvent, persistMessage, verifySender, trace, text, value };
}
describe('web DM transfer control boundary', () => {
    it('persists controls and finishes ratchet recovery before notifying their owner and deleting the pod copy', async () => {
        const h = await fixture(); await h.dm.drainOnce();
        expect(h.trace).toEqual(['persist', 'receipt', 'finish', 'ready', 'delete']);
        expect(h.handlers.persist.mock.calls[0][0]).toMatchObject({ text: h.text, messageId: h.value.eventId,
            authenticatedFrom: alice, receiveId: expect.stringMatching(/^[a-f0-9]{64}$/) });
        expect(h.handleEvent).not.toHaveBeenCalled(); expect(h.persistMessage).not.toHaveBeenCalled();
    });
    it('keeps the exact ciphertext and spent-key recovery pending when the typed inbox refuses storage', async () => {
        const h = await fixture(); h.handlers.persist.mockResolvedValue(false); await h.dm.drainOnce();
        expect(h.receipts.remember).not.toHaveBeenCalled(); expect(h.e2e.finishDmReceive).not.toHaveBeenCalled();
        expect(h.pod.podDeleteDmDrop).not.toHaveBeenCalled(); expect(h.handleEvent).not.toHaveBeenCalled();
        h.handlers.persist.mockResolvedValue(true); await h.dm.drainOnce(); expect(h.pod.podDeleteDmDrop).toHaveBeenCalledTimes(1);
    });
    it('retries the ready boundary from a durable receipt without decrypting or dispatching a normal message again', async () => {
        const h = await fixture(); h.handlers.ready.mockResolvedValueOnce(false); await h.dm.drainOnce();
        expect(h.pod.podDeleteDmDrop).not.toHaveBeenCalled(); expect(h.receipts.remember).toHaveBeenCalledTimes(1);
        await h.dm.drainOnce(); expect(h.handlers.recovered).toHaveBeenCalledTimes(1);
        expect(h.e2e.ratchetDecrypt).toHaveBeenCalledTimes(1); expect(h.handlers.persist).toHaveBeenCalledTimes(1);
        expect(h.pod.podDeleteDmDrop).toHaveBeenCalledTimes(1); expect(h.handleEvent).not.toHaveBeenCalled();
    });
    it('waits for recoverable ratchet state before marking the persisted control ready', async () => {
        const h = await fixture(); h.e2e.finishDmReceive.mockResolvedValueOnce(false); await h.dm.drainOnce();
        expect(h.handlers.ready).not.toHaveBeenCalled(); expect(h.pod.podDeleteDmDrop).not.toHaveBeenCalled();
        await h.dm.drainOnce(); expect(h.handlers.recovered).toHaveBeenCalledTimes(1); expect(h.e2e.ratchetDecrypt).toHaveBeenCalledTimes(1);
    });
    it.each(['unsigned', 'unencrypted', 'unavailable', 'unknown-version', 'no-owner'])('never renders %s protocol text as chat', async mode => {
        const h = await fixture();
        if (mode === 'unsigned') h.verifySender.mockResolvedValue(false);
        if (mode === 'unavailable') h.verifySender.mockResolvedValue('unavailable');
        if (mode === 'unencrypted') { h.envelope.e2e = false; h.envelope.content = h.text; }
        if (mode === 'unknown-version') { h.e2e.ratchetDecrypt.mockResolvedValue('[proxion-direct-file:v99]{}'); h.handlers.persist.mockResolvedValue(false); }
        if (mode === 'no-owner') h.dm.setControlHandlers(null);
        await h.dm.drainOnce(); expect(h.handleEvent).not.toHaveBeenCalled(); expect(h.persistMessage).not.toHaveBeenCalled();
        expect(h.pod.podDeleteDmDrop).not.toHaveBeenCalled();
    });
    it('does not notify or delete when the account changes while typed persistence completes', async () => {
        const h = await fixture(); h.handlers.persist.mockImplementation(async () => { h.dm.stop(); return true; });
        await h.dm.drainOnce(); expect(h.handlers.ready).not.toHaveBeenCalled(); expect(h.pod.podDeleteDmDrop).not.toHaveBeenCalled();
    });
    it('strict control publication requires encryption, a signature and the current device signer', async () => {
        for (const [sign, expected] of [[null, false], [async () => null, false], [async () => ({ signer: alice.deviceId, sig: 'different-device' }), false], [async () => ({ signer: bob.deviceId, sig: 'signed' }), true]]) {
            const pod = { podDropDm: vi.fn(async () => true) }, dm = createWebDm({ pod, getSelfWebId: () => bob.webId, getMyDeviceId: () => bob.deviceId, signEnvelope: sign });
            const payload = { target_webid: alice.webId, message_id: 'control', content: 'cipher', e2e: true };
            expect(await dm.dropDm(payload, { requireSigned: true })).toBe(expected);
            if (pod.podDropDm.mock.calls.length) expect(pod.podDropDm.mock.calls[0][1].signer).toBe(bob.deviceId);
            expect(await dm.dropDm({ ...payload, e2e: false }, { requireSigned: true })).toBe(false);
        }
    });
    it('checks the publication caller fence after signing and does not POST an obsolete control', async () => {
        let valid = true; const pod = { podDropDm: vi.fn() };
        const dm = createWebDm({ pod, getSelfWebId: () => bob.webId, getMyDeviceId: () => bob.deviceId,
            signEnvelope: async () => { valid = false; return { signer: bob.deviceId, sig: 'signed' }; } });
        expect(await dm.dropDm({ target_webid: alice.webId, message_id: 'control', content: 'cipher', e2e: true }, { requireSigned: true, current: () => valid })).toBe(false);
        expect(pod.podDropDm).not.toHaveBeenCalled();
    });
});
