import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createDirectFiles } from './direct-files.js';
import { createDirectFileStore } from './direct-file-store.js';
import { encodeDirectFileControl, decodeDirectFileControl, directFileScope, directFileControl, directFileConversation, directStreamManifest } from './direct-file-protocol.js';
import { canReleaseDirectSource } from './direct-file-sources.js';
import { encodeDirectFileChunk, encodeDirectFileEnd } from './direct-file-frames.js';
import { ed25519PubToDid } from './callsec.js';
import { alice, bob, now, uuid, offer, control } from './scripts/direct-file-fixtures.mjs';

const live = [];
afterEach(() => live.splice(0).forEach(service => service.stop()));
async function fixture(self = alice, { PC = class {}, isPeerAllowed = () => true, resolvePeer, onChange, createStreamSink, localWebId } = {}) {
    const store = createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange }), sessions = [], records = new Map(), callbacks = [], queue = [];
    let epoch = 1, enabled = true, active = true, peerVersion = 1, clock = now, sends = true;
    const sent = [], transport = {
        compact: vi.fn((peer, options) => store.journal.compact(self, peer, { ...options, now: clock }).then(result => ({ ok: true, ...result }))),
        sendProtected: vi.fn(async request => { sent.push(request); return { accepted: true, id: request.id }; }),
        subscribe: fn => { callbacks.push(fn); return () => {}; },
        drain: async handler => {
            while (queue.length) {
                const row = queue[0]; if (!await handler(row.control, row.control.from)) break;
                await store.applied(row.scope, row.control.eventId); queue.shift();
            } return true;
        },
    };
    const history = { get: vi.fn(async id => records.get(id) || null),
        save: vi.fn(async (message, options) => { if (!options.current()) return false; records.set(message.message_id, structuredClone(message)); return true; }),
        saveFile: vi.fn(async (message, blob, options) => {
            const data_b64 = Buffer.from(await blob.arrayBuffer()).toString('base64');
            if (!options.current()) return false;
            records.set(message.message_id, { ...structuredClone(message), file: { ...message.file, data_b64 }, blob }); return true;
        }) };
    function sessionFactory(options) {
        const { offer: value } = options, sender = value.from.webId === self.webId || value.from.webId === localWebId;
        let state = { offer: value, self, peer: sender ? value.to : value.from, role: sender ? 'sender' : 'recipient', phase: 'waiting-peer',
            metadataSubmitted: false, bytes: 0, sessionId: null, delivered: false, received: false, events: [] };
        if (options.resume) state = { ...state, phase: 'connecting', bytes: options.resume.request.bytes, sessionId: options.resume.request.sessionId,
            checkpointPresent: !sender, checkpointBytes: options.resume.request.bytes, connection: { resumeEventId: options.resume.request.eventId, ackEventId: options.resume.ack.eventId } };
        const issued = new Set(), emit = extra => { state = { ...state, ...extra }; options.onState(state); };
        const session = { options, snapshot: () => state, authorizes: control => issued.has(control.eventId),
            announce: async () => { const result = await options.publish(value); if (result.ok) emit({ metadataSubmitted: true }); return result.ok; },
            accept: vi.fn(async () => { emit({ phase: 'connecting', sessionId: uuid(700) }); return true; }),
            decline: async () => { emit({ phase: 'declined' }); return true; }, cancel: async () => { emit({ phase: 'cancelled' }); return true; },
            receive: async control => { emit({ events: [...state.events, control.eventId] }); return true; },
            dispose: vi.fn(() => { emit({ disposed: true }); }), emit,
            retryCommit: vi.fn(async () => true), retryReceipt: vi.fn(async () => true),
            startResume: vi.fn(async () => true),
        };
        sessions.push(session); return session;
    }
    const onMessage = vi.fn(), onOffer = vi.fn();
    const service = createDirectFiles({ getContext: () => ({ ready: active, self, ...(localWebId ? { localWebId } : {}), epoch, pub: 'A'.repeat(43), historyEnabled: enabled, sendEnabled: sends }),
        store, transport, history, now: () => clock, PC, sessionFactory, onMessage, onOffer, isPeerAllowed, ...(onChange ? { onChange } : {}), ...(createStreamSink ? { createStreamSink } : {}),
        resolvePeer: resolvePeer || (async peerWebId => ({ version: peerVersion, resumeVersion: 1, availabilityVersion: 1, principal: peerWebId === bob.webId ? bob : alice })) });
    live.push(service);
    async function incoming(control) {
        const row = await store.receiveControl(encodeDirectFileControl(control, { now }), { self, authenticatedFrom: control.from, receiveId: 'a'.repeat(64) });
        await store.ready(row.scope, row.id); queue.push({ ...row, control }); await service.drain();
    }
    return { service, store, sessions, records, sent, transport, history, onMessage, onOffer, incoming,
        sendEnabled: value => { sends = value; }, epoch: () => { epoch++; }, historyEnabled: value => { enabled = value; }, active: value => { active = value; }, peerVersion: value => { peerVersion = value; }, advance: ms => { clock += ms; } };
}
const file = () => new Blob(['direct bytes stay local'], { type: 'text/plain' });
describe('outgoing pause preserves file protocol support', () => {
    it('rejects before reading bytes or reserving any durable source/control while remaining receive-capable', async () => {
        const h = await fixture(); h.sendEnabled(false); const blob = file(), read = vi.spyOn(blob, 'arrayBuffer');
        expect(h.service.available()).toBe(true); expect(h.service.newOffersPaused()).toBe(true);
        expect(await h.service.send(bob.webId, blob, { name: 'paused.txt', mime: 'text/plain' })).toEqual({ ok: false, reason: 'file_sends_paused' });
        expect(read).not.toHaveBeenCalled(); expect(h.sent).toEqual([]); expect(h.sessions).toEqual([]);
        expect(await h.store.outgoingTo(alice, bob.webId)).toEqual([]);
        expect((await h.service.usage(bob.webId)).count).toBe(0);
    });
    it('allows exact retry of an admitted offer while preventing Send again from reading a new source', async () => {
        const h = await fixture();
        h.transport.sendProtected.mockImplementationOnce(async request => { h.sent.push(request); return { accepted: false, id: request.id }; });
        const sent = await h.service.send(bob.webId, file(), { name: 'note.txt', mime: 'text/plain' });
        expect(sent.ok).toBe(false);
        h.sendEnabled(false); const original = h.sent[0].text;
        expect((await h.service.action(sent.transferId, 'retry')).ok).toBe(true); expect(h.sent.at(-1).text).toBe(original);
        expect(h.sent).toHaveLength(2);
        h.history.get.mockClear();
        expect((await h.service.resend(sent.transferId)).reason).toBe('file_sends_paused');
        expect(h.history.get).not.toHaveBeenCalled();
        expect(h.service.list(bob.webId)[0].newOffersPaused).toBe(true);
    });
    it('continues authenticated incoming offer acceptance while local outgoing creation is paused', async () => {
        const h = await fixture(bob), value = await offer(); h.sendEnabled(false);
        await h.incoming(value); expect((await h.service.action(value.transferId, 'accept')).ok).toBe(true);
        expect(h.sessions[0].accept).toHaveBeenCalledOnce();
    });
});
describe('application source availability', () => {
    it('publishes a checked original-sender observation without a new offer, session or saved message', async () => {
        const h = await fixture(); const sent = await h.service.send(bob.webId, file(), { name: 'note.txt', mime: 'text/plain' });
        const sessions = h.sessions.length; expect((await h.service.action(sent.transferId, 'availability')).ok).toBe(true);
        const report = decodeDirectFileControl(h.sent.at(-1).text);
        expect(report).toMatchObject({ kind: 'lease', available: true, transferId: sent.transferId });
        expect(h.sent.filter(row => decodeDirectFileControl(row.text).kind === 'offer')).toHaveLength(1);
        expect(h.sessions).toHaveLength(sessions); expect(h.records.size).toBe(0);
        expect(h.service.list(bob.webId)[0]).toMatchObject({ phase: 'waiting-peer', sourceStatus: 'available', delivered: false, canReportAvailability: true });
        await h.service.action(sent.transferId, 'availability'); expect(h.sent).toHaveLength(2);
    });
    it('keeps a submitted offer published after reload with missing source bytes and permits an honest unavailable report', async () => {
        const h = await fixture(); const sent = await h.service.send(bob.webId, file(), { name: 'note.txt', mime: 'text/plain' });
        await h.store.removeSource(directFileScope(alice, bob), sent.transferId); h.service.stop(); expect(await h.service.restorePeer(bob.webId)).toBe(true);
        expect(h.service.list(bob.webId)[0]).toMatchObject({ metadataSubmitted: true, sourceAvailable: false, canReportAvailability: true });
        expect((await h.service.action(sent.transferId, 'availability')).ok).toBe(true);
        expect(decodeDirectFileControl(h.sent.at(-1).text)).toMatchObject({ kind: 'lease', available: false });
        h.service.stop(); await h.service.restorePeer(bob.webId);
        expect(h.service.list(bob.webId)[0]).toMatchObject({ metadataSubmitted: true, sourceStatus: 'unavailable', sourceAvailable: false });
        expect(h.sent.filter(row => decodeDirectFileControl(row.text).kind === 'offer')).toHaveLength(1);
    });
    it('verifies history-only bytes for a positive report without consuming another source slot', async () => {
        const h = await fixture(); const sent = await h.service.send(bob.webId, file(), { name: 'note.txt', mime: 'text/plain' }), value = decodeDirectFileControl(h.sent[0].text);
        h.records.set(sent.transferId, { message_id: sent.transferId, thread_id: bob.webId, from_webid: alice.webId, e2e: false,
            file: { filename: value.file.name, mime_type: value.file.mime, size: value.file.size, _directHash: value.file.digest, _directKind: value.file.kind,
                data_b64: Buffer.from(await file().arrayBuffer()).toString('base64') } });
        await h.store.removeSource(directFileScope(alice, bob), sent.transferId); h.service.stop(); await h.service.restorePeer(bob.webId);
        expect((await h.service.action(sent.transferId, 'availability')).ok).toBe(true);
        expect(decodeDirectFileControl(h.sent.at(-1).text).available).toBe(true); expect((await h.service.usage(bob.webId)).count).toBe(0);
    });
    it('restores a pending report and retries its exact metadata identity after a lost acknowledgement', async () => {
        const h = await fixture(); const sent = await h.service.send(bob.webId, file(), { name: 'note.txt', mime: 'text/plain' });
        h.transport.sendProtected.mockImplementationOnce(async request => { h.sent.push(request); return { accepted: false }; });
        expect((await h.service.action(sent.transferId, 'availability')).reason).toBe('metadata_unconfirmed'); const report = h.sent.at(-1).text;
        h.service.stop(); await h.service.restorePeer(bob.webId);
        expect(h.service.list(bob.webId)[0].availabilityPending).toBe(true);
        expect((await h.service.action(sent.transferId, 'retry-availability')).ok).toBe(true); expect(h.sent.at(-1).text).toBe(report);
        expect(h.service.list(bob.webId)[0].availabilityPending).toBe(false);
    });
    it('keeps reconnect ownership intact when an availability report arrives and treats expiry as unknown', async () => {
        const h = await checkpointFixture({ complete: false }); await h.service.action(h.value.transferId, 'resume');
        const request = decodeDirectFileControl(h.sent[0].text), count = h.sessions.length;
        await h.incoming(control(h.value, 'lease', { eventId: uuid(166), available: true, leaseUntil: now + 60000 }));
        expect(h.item()).toMatchObject({ sourceStatus: 'available', phase: 'waiting-reconnect', reconnectWaiting: true, checkpointPresent: true });
        expect(h.sessions).toHaveLength(count); h.advance(60000); expect(h.item().sourceStatus).toBe('unknown');
        await h.incoming(control(h.value, 'resume-accept', { v: 2, sessionId: request.sessionId, eventId: uuid(167), attempt: request.attempt,
            resumeEventId: request.eventId, bytes: request.bytes, prefixDigest: request.prefixDigest, expiresAt: request.expiresAt }));
        expect(h.sessions.at(-1).options.resume).toMatchObject({ request }); expect(h.sessions.at(-1).startResume).toHaveBeenCalledOnce();
    });
    it('refuses recipient, live-transfer and closed-transfer publication, and fences a stale initiating view', async () => {
        const recipient = await fixture(bob), value = await offer(); await recipient.incoming(value);
        expect((await recipient.service.action(value.transferId, 'availability')).ok).toBe(false); expect(recipient.sent).toHaveLength(0);
        const h = await fixture(); const sent = await h.service.send(bob.webId, file(), { name: 'note.txt', mime: 'text/plain' });
        for (const phase of ['connecting', 'transferring', 'saved', 'delivered', 'cancelled']) {
            h.sessions[0].emit({ phase }); expect((await h.service.action(sent.transferId, 'availability')).ok).toBe(false);
        }
        h.sessions[0].emit({ phase: 'waiting-peer' }); let release, active = true;
        h.history.get.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
        const reporting = h.service.action(sent.transferId, 'availability', { current: () => active });
        await vi.waitFor(() => expect(release).toBeTypeOf('function')); active = false; release(null); expect((await reporting).reason).toBe('context_changed'); expect(h.sent).toHaveLength(1);
    });
});
describe('application journal cleanup ownership', () => {
    async function ended(h) {
        const sent = await h.service.send(bob.webId, file(), { name: 'note.txt', mime: 'text/plain' });
        const value = decodeDirectFileControl(h.sent[0].text), cancel = control(value, 'cancel', { eventId: uuid(89), reason: 'cancelled' });
        await h.store.putControl(directFileScope(alice, bob), encodeDirectFileControl(cancel)); await h.store.submitted(directFileScope(alice, bob), cancel.eventId);
        expect(sent.ok).toBe(true); h.service.stop(); expect(await h.service.restorePeer(bob.webId)).toBe(true); return value;
    }
    it('retains source and ended presentation through cleanup and reload without opening another session', async () => {
        const h = await fixture(), value = await ended(h), count = h.sessions.length;
        expect(await h.service.compact(bob.webId)).toMatchObject({ ok: true, archived: 1 });
        expect(h.service.list(bob.webId)[0]).toMatchObject({ archived: true, phase: 'cancelled', sourceAvailable: true });
        h.service.stop(); expect(await h.service.restorePeer(bob.webId)).toBe(true);
        expect(h.sessions).toHaveLength(count); expect(h.service.list(bob.webId)[0]).toMatchObject({ archived: true, phase: 'cancelled', sourceAvailable: true });
        expect(await (await h.service.readSource(value.transferId)).blob.text()).toBe('direct bytes stay local');
        expect((await h.service.action(value.transferId, 'cancel')).ok).toBe(false);
        expect((await h.service.resend(value.transferId)).ok).toBe(true); expect(h.service.list(bob.webId)).toHaveLength(2);
        expect((await h.service.usage(bob.webId)).journal).toMatchObject({ archived: 1, outgoing: 1 });
    });
    it('forgets settled transfers and their cached source once the retention period has passed', async () => {
        const h = await fixture(), value = await ended(h);
        expect(await h.service.forgetFinished({ maxAgeMs: 86400000 })).toEqual({ ok: true, forgotten: 0 });
        expect(h.service.list(bob.webId)[0]).toMatchObject({ archived: true });
        h.advance(86400000);
        expect(await h.service.forgetFinished({ maxAgeMs: 86400000 })).toEqual({ ok: true, forgotten: 1 });
        expect(h.service.list(bob.webId)).toEqual([]);
        expect(await h.service.readSource(value.transferId)).toBeNull();
        expect(await h.store.journal.lookup(alice, bob.webId, value.transferId)).toBeNull();
        h.service.stop(); expect(await h.service.restorePeer(bob.webId)).toBe(true); expect(h.service.list(bob.webId)).toEqual([]);
    });
    it('refuses cleanup during a live transfer, a pending receipt, or an unfinished history save', async () => {
        for (const state of [{ phase: 'connecting' }, { phase: 'transferring' }, { phase: 'saved', receiptPending: true }, { phase: 'cancelled', endPending: true }]) {
            const h = await fixture(); await h.service.send(bob.webId, file(), { name: 'note.txt', mime: 'text/plain' });
            h.sessions[0].emit(state);
            expect(await h.service.compact(bob.webId)).toMatchObject({ ok: false, reason: 'journal_busy' }); expect(h.transport.compact).not.toHaveBeenCalled();
        }
    });
    it('refuses cleanup while a received control is still being applied', async () => {
        const h = await fixture(); await h.service.send(bob.webId, file(), { name: 'note.txt', mime: 'text/plain' });
        const value = decodeDirectFileControl(h.sent[0].text); let release, entered;
        const reached = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
        h.sessions[0].receive = async () => { entered(); await gate; return true; };
        const applying = h.incoming(control(value, 'accept', { eventId: uuid(171), sessionId: uuid(172) })); await reached;
        expect(await h.service.compact(bob.webId)).toMatchObject({ ok: false, reason: 'journal_busy' }); expect(h.transport.compact).not.toHaveBeenCalled();
        release(); await applying;
        expect((await h.service.compact(bob.webId)).ok).toBe(true);
    });
    it('fences the peer during cleanup and rejects late view confirmation before any retirement', async () => {
        const h = await fixture(), value = await ended(h); let release, entered, active = true;
        const begun = new Promise(resolve => { entered = resolve; });
        h.transport.compact.mockImplementationOnce(async (_peer, options) => {
            await new Promise(resolve => { release = resolve; entered(); });
            return { ok: options.current(), archived: 0, transfers: [] };
        });
        const cleaning = h.service.compact(bob.webId, { current: () => active }); await begun;
        expect((await h.service.send(bob.webId, file())).reason).toBe('journal_busy');
        expect((await h.service.action(value.transferId, 'cancel')).ok).toBe(false);
        expect(h.service.list(bob.webId)[0]).toMatchObject({ busy: true, journalBusy: true });
        active = false; release(); expect(await cleaning).toMatchObject({ ok: false, reason: 'context_changed' });
        expect(h.service.list(bob.webId)[0].busy).toBe(false);
        expect(await h.store.control(directFileScope(alice, bob), value.eventId)).not.toBe(null);
    });
    it('loads older archived transfer authority on demand for verified forwarding', async () => {
        const h = await fixture(), original = await offer(), scope = directFileScope(alice, bob);
        h.records.set(original.transferId, { message_id: original.transferId, thread_id: bob.webId, from_webid: alice.webId, e2e: false,
            file: { filename: original.file.name, mime_type: original.file.mime, size: original.file.size,
                _directHash: original.file.digest, _directKind: original.file.kind, data_b64: Buffer.from(await file().arrayBuffer()).toString('base64') } });
        for (let i = 0; i < 66; i++) {
            const value = i ? { ...original, eventId: uuid(100 + i), transferId: uuid(200 + i) } : original;
            for (const event of [value, control(value, 'cancel', { eventId: uuid(300 + i), reason: 'cancelled' })]) {
                await h.store.putControl(scope, encodeDirectFileControl(event)); await h.store.submitted(scope, event.eventId);
            }
            await h.store.journal.compact(alice, bob.webId, { now: now + i });
        }
        expect(await h.service.restorePeer(bob.webId)).toBe(true); expect(h.service.list(bob.webId)).toHaveLength(64); expect(h.service.has(original.transferId)).toBe(false);
        expect(await h.service.restoreTransfer(bob.webId, original.transferId)).toBe(true);
        expect(await (await h.service.readSource(original.transferId)).blob.text()).toBe('direct bytes stay local');
        expect(await h.service.restoreTransfer(alice.webId, original.transferId)).toBe(false); expect(h.sessions).toHaveLength(0);
    });
    it('keeps older archived cache owners accessible for explicit slot recovery beyond the recent-card window', async () => {
        const h = await fixture(), original = await offer(), scope = directFileScope(alice, bob);
        await h.store.retainSource(scope, original.transferId, original.file, file());
        for (let i = 0; i < 65; i++) {
            const value = i ? { ...original, eventId: uuid(100 + i), transferId: uuid(200 + i) } : original;
            for (const event of [value, control(value, 'cancel', { eventId: uuid(300 + i), reason: 'cancelled' })]) {
                await h.store.putControl(scope, encodeDirectFileControl(event)); await h.store.submitted(scope, event.eventId);
            }
            await h.store.journal.compact(alice, bob.webId, { now: now + i });
        }
        expect((await h.store.journal.recent(alice, bob.webId)).some(row => row.transferId === original.transferId)).toBe(false);
        expect(await h.service.restorePeer(bob.webId)).toBe(true); expect(h.service.list(bob.webId)).toHaveLength(65);
        expect(h.service.list(bob.webId).find(item => item.offer.transferId === original.transferId)).toMatchObject({ archived: true, retainedSource: true, phase: 'cancelled' });
        expect((await h.service.releaseSource(original.transferId)).ok).toBe(true);
        expect((await h.service.usage(bob.webId)).count).toBe(0); expect((await h.service.usage(bob.webId)).journal.archived).toBe(65);
    });
});
async function checkpointFixture({ complete = true } = {}) {
    const h = await fixture(bob), value = await offer(), accept = control(value, 'accept', { sessionId: uuid(44) });
    await h.incoming(value); const options = { offer: value, self: bob, sessionId: accept.sessionId };
    await h.store.checkpoints.begin({ ...options, accept });
    await h.store.checkpoints.append({ ...options, frame: encodeDirectFileChunk(0, new Uint8Array(await file().arrayBuffer())) });
    if (complete) await h.store.checkpoints.finish({ ...options, end: encodeDirectFileEnd(value, accept.sessionId) });
    h.service.stop(); expect(await h.service.restorePeer(alice.webId)).toBe(true);
    return { ...h, value, accept, options, item: () => h.service.list(alice.webId).find(item => item.offer.transferId === value.transferId) };
}
describe('application checkpoint recovery', () => {
    it('keeps a pending reconnect owned when Finish saving is unavailable in its current phase', async () => {
        const h = await checkpointFixture({ complete: false }); await h.service.action(h.value.transferId, 'resume');
        const request = decodeDirectFileControl(h.sent[0].text);
        expect((await h.service.action(h.value.transferId, 'checkpoint')).reason).toBe('unavailable');
        const ack = control(h.value, 'resume-accept', { v: 2, sessionId: request.sessionId, eventId: uuid(156), attempt: request.attempt,
            resumeEventId: request.eventId, bytes: request.bytes, prefixDigest: request.prefixDigest, expiresAt: request.expiresAt });
        await h.incoming(ack); expect(h.sessions.at(-1).options.resume).toMatchObject({ request, ack });
        expect(h.sessions.at(-1).startResume).toHaveBeenCalledTimes(1);
    });
    it('clears a finished transfer on request once this device no longer holds the file', async () => {
        const h = await fixture(), original = await offer(), scope = directFileScope(alice, bob);
        for (const event of [original, control(original, 'cancel', { eventId: uuid(901), reason: 'cancelled' })]) {
            await h.store.putControl(scope, encodeDirectFileControl(event)); await h.store.submitted(scope, event.eventId);
        }
        expect(await h.service.restorePeer(bob.webId)).toBe(true); expect(h.service.list(bob.webId)).toHaveLength(1);
        expect(await h.service.clearPast(bob.webId)).toMatchObject({ ok: true, archived: 1 });
        expect(h.service.list(bob.webId)).toHaveLength(0);
    });
    it('resumes a stopped download by itself, once, and not again straight away', async () => {
        const h = await checkpointFixture({ complete: false });
        expect(await h.service.resumeWaiting(alice.webId)).toBe(1);
        expect(decodeDirectFileControl(h.sent[0].text)).toMatchObject({ kind: 'resume', sessionId: h.accept.sessionId, attempt: 1 });
        expect(await h.service.resumeWaiting(alice.webId)).toBe(0);
        expect(h.sent).toHaveLength(1);
    });
    it('installs a resumed session only after an authenticated matching acknowledgement and preserves the original transfer identity', async () => {
        const h = await checkpointFixture({ complete: false }); expect((await h.service.action(h.value.transferId, 'resume')).ok).toBe(true);
        const request = decodeDirectFileControl(h.sent[0].text); expect(request).toMatchObject({ kind: 'resume', v: 2, sessionId: h.accept.sessionId });
        expect(h.service.list(alice.webId)[0]).toMatchObject({ phase: 'waiting-reconnect', checkpointPresent: true });
        const ack = control(h.value, 'resume-accept', { v: 2, sessionId: request.sessionId, eventId: uuid(155), attempt: request.attempt,
            resumeEventId: request.eventId, bytes: request.bytes, prefixDigest: request.prefixDigest, expiresAt: request.expiresAt });
        await h.incoming(ack);
        expect(h.sessions.at(-1).options.resume).toMatchObject({ request, ack }); expect(h.sessions.at(-1).startResume).toHaveBeenCalledTimes(1);
        expect(h.service.list(alice.webId)[0]).toMatchObject({ phase: 'connecting', sessionId: h.accept.sessionId });
        expect((await h.store.outgoingTo(bob, alice.webId)).filter(row => row.kind === 'accept')).toHaveLength(1); expect(h.records.size).toBe(0);
    });
    it('preserves the pending end-control owner instead of discarding its checkpoint', async () => {
        const h = await fixture(bob), value = await offer(), accept = control(value, 'accept', { sessionId: uuid(44) });
        await h.incoming(value); await h.store.checkpoints.begin({ offer: value, self: bob, accept });
        h.sessions[0].emit({ phase: 'cancelled', sessionId: accept.sessionId, checkpointPresent: true, endPending: true });
        expect((await h.service.discardCheckpoint(value.transferId)).reason).toBe('unavailable');
        expect(await h.store.checkpoints.info({ offer: value, self: bob })).not.toBe(null); expect(h.sessions[0].dispose).not.toHaveBeenCalled();
    });
    it('keeps a damaged checkpoint visible for explicit cleanup instead of aborting conversation restoration', async () => {
        const h = await checkpointFixture(); h.store.checkpoints.info = vi.fn(async () => { throw Object.assign(Error('Damaged cursor'), { code: 'checkpoint_corrupt' }); });
        h.service.stop(); expect(await h.service.restorePeer(alice.webId)).toBe(true);
        expect(h.item()).toMatchObject({ checkpointPresent: true, checkpointDamaged: true, checkpointComplete: false, received: false });
        expect((await h.service.discardCheckpoint(h.value.transferId)).ok).toBe(true);
        expect(h.item().checkpointPresent).toBe(false); expect(h.sent).toHaveLength(0);
    });
    it('finishes verified bytes after reload under the original accepted session, then sends a receipt', async () => {
        const h = await checkpointFixture(); expect(h.item()).toMatchObject({ phase: 'interrupted', received: false, historySaved: false, checkpointComplete: true, liveSession: false });
        expect(h.records.size).toBe(0); expect(h.sent).toHaveLength(0);
        h.transport.sendProtected.mockImplementation(async request => {
            expect(decodeDirectFileControl(request.text)).toMatchObject({ kind: 'receipt', sessionId: h.accept.sessionId, offerEventId: h.value.eventId });
            expect(h.records.get(h.value.transferId).file.data_b64).toBe(Buffer.from(await file().arrayBuffer()).toString('base64'));
            expect(await h.store.checkpoints.info(h.options)).toBe(null);
            h.sent.push(request); return { accepted: true, id: request.id };
        });
        expect((await h.service.action(h.value.transferId, 'checkpoint')).ok).toBe(true);
        expect(h.item()).toMatchObject({ phase: 'saved', received: true, historySaved: true, checkpointPresent: false, receiptPending: false });
        expect(h.sent).toHaveLength(1); expect(h.sessions).toHaveLength(1);
        expect(await (await h.service.readSource(h.value.transferId)).blob.text()).toBe('direct bytes stay local');
        expect((await h.service.usage(alice.webId)).checkpoints.count).toBe(0);
    });
    it('preserves a complete checkpoint and its save action through repeated history refusals', async () => {
        const h = await checkpointFixture(); h.history.saveFile.mockResolvedValueOnce(false);
        expect((await h.service.action(h.value.transferId, 'checkpoint')).ok).toBe(false);
        expect(h.item()).toMatchObject({ received: false, checkpointPresent: true, checkpointComplete: true, historySaved: false });
        expect(h.sent).toHaveLength(0); expect((await h.store.checkpoints.load(h.options)).complete).toBe(true);
        expect((await h.service.action(h.value.transferId, 'checkpoint')).ok).toBe(true); expect(h.sent).toHaveLength(1);
    });
    it('keeps retained progress visible if detaching a live session is followed by a failed save', async () => {
        const h = await fixture(bob), value = await offer(), accept = control(value, 'accept', { sessionId: uuid(44) }), options = { offer: value, self: bob, sessionId: uuid(44) };
        await h.incoming(value); await h.store.checkpoints.begin({ ...options, accept });
        await h.store.checkpoints.append({ ...options, frame: encodeDirectFileChunk(0, new Uint8Array(await file().arrayBuffer())) });
        await h.store.checkpoints.finish({ ...options, end: encodeDirectFileEnd(value, accept.sessionId) });
        h.sessions[0].emit({ phase: 'waiting-storage', sessionId: accept.sessionId, checkpointPresent: true, checkpointBytes: value.file.size, checkpointComplete: true });
        h.history.saveFile.mockResolvedValueOnce(false); expect((await h.service.action(value.transferId, 'checkpoint')).ok).toBe(false);
        expect(h.service.list(alice.webId)[0]).toMatchObject({ checkpointPresent: true, checkpointComplete: true, liveSession: false, received: false });
        expect(h.sent).toHaveLength(0);
    });
    it('does not finish or acknowledge a prefix even when every byte arrived without an end frame', async () => {
        const h = await checkpointFixture({ complete: false }); expect(h.item()).toMatchObject({ checkpointBytes: h.value.file.size, checkpointComplete: false, received: false });
        expect((await h.service.action(h.value.transferId, 'checkpoint')).ok).toBe(false);
        expect(h.records.size).toBe(0); expect(h.sent).toHaveLength(0); expect(await h.service.readSource(h.value.transferId)).toBe(null);
    });
    it('discards only explicitly selected retained bytes and preserves original control ownership', async () => {
        const h = await checkpointFixture({ complete: false });
        expect((await h.service.discardCheckpoint(h.value.transferId, { current: () => false })).ok).toBe(false);
        expect(h.item().checkpointPresent).toBe(true);
        expect((await h.service.discardCheckpoint(h.value.transferId)).ok).toBe(true); expect(h.item().checkpointPresent).toBe(false);
        expect(await h.store.checkpoints.load(h.options)).toBe(null);
        expect(await h.store.control(directFileScope(bob, alice), h.accept.eventId)).not.toBe(null);
        expect((await h.store.incoming(bob)).find(row => row.id === h.value.eventId).state).toBe('applied');
        expect(h.sent).toHaveLength(0); expect(h.records.size).toBe(0);
    });
    it('does not revive cancelled transfers even if their full checkpoint remains', async () => {
        const h = await checkpointFixture(); await h.incoming(control(h.value, 'cancel', { reason: 'cancelled', eventId: uuid(87) }));
        expect(h.item().phase).toBe('cancelled'); expect((await h.service.action(h.value.transferId, 'checkpoint')).reason).toBe('unavailable');
        expect(h.records.size).toBe(0); expect(h.sent).toHaveLength(0); expect(h.item().checkpointComplete).toBe(true);
        expect((await h.service.discardCheckpoint(h.value.transferId)).ok).toBe(true);
    });
    it('allows a fully received local file to finish saving after expiry without publishing expired controls', async () => {
        const h = await checkpointFixture(); h.advance(3600001);
        expect((await h.service.action(h.value.transferId, 'checkpoint')).ok).toBe(true);
        expect(h.item()).toMatchObject({ phase: 'saved', received: true, receiptPending: false, checkpointPresent: false }); expect(h.sent).toHaveLength(0);
    });
    it('fences a late checkpoint load when its account changes', async () => {
        const h = await checkpointFixture(), load = h.store.checkpoints.load;
        h.store.checkpoints.load = async options => { h.epoch(); return load(options); };
        expect((await h.service.action(h.value.transferId, 'checkpoint')).ok).toBe(false);
        expect(h.records.size).toBe(0); expect(h.sent).toHaveLength(0); expect(h.service.list(alice.webId)).toEqual([]);
        expect(await load(h.options)).toMatchObject({ complete: true });
    });
    it('cancels a held history save without a late receipt or removal of the retained bytes', async () => {
        const h = await checkpointFixture(), save = h.history.saveFile; let finish;
        h.history.saveFile = async (...args) => { await new Promise(resolve => { finish = resolve; }); return save(...args); };
        const pending = h.service.action(h.value.transferId, 'checkpoint'); await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
        expect((await h.service.action(h.value.transferId, 'cancel')).ok).toBe(true); finish(); expect((await pending).ok).toBe(false);
        expect(h.item()).toMatchObject({ phase: 'cancelled', received: false, checkpointPresent: true });
        expect(h.records.size).toBe(0); expect(h.sent.every(request => decodeDirectFileControl(request.text).kind !== 'receipt')).toBe(true);
        expect((await h.store.checkpoints.load(h.options)).complete).toBe(true);
    });
    it('retries the exact original receipt if publication is interrupted after recovery commits history', async () => {
        const h = await checkpointFixture(); h.transport.sendProtected.mockResolvedValueOnce({ accepted: false });
        expect((await h.service.action(h.value.transferId, 'checkpoint')).ok).toBe(false);
        expect(h.item()).toMatchObject({ phase: 'saved', received: true, receiptPending: true, checkpointPresent: false });
        const first = h.transport.sendProtected.mock.calls[0][0]; h.service.stop(); await h.service.restorePeer(alice.webId);
        expect((await h.service.action(h.value.transferId, 'retry')).ok).toBe(true);
        expect(h.transport.sendProtected.mock.calls[1][0].text).toEqual(first.text);
        expect(h.transport.sendProtected.mock.calls[1][0].id).toBe(first.id);
    });
});
describe('application direct-file ownership', () => {
    it('retains source and offer before publication without creating a delivered history message', async () => {
        const h = await fixture(), admitted = vi.fn();
        const result = await h.service.send(bob.webId, file(), { name: 'notes.txt', mime: 'text/plain' }, { onAdmitted: admitted });
        expect(result.ok).toBe(true); expect(admitted).toHaveBeenCalledWith(result.transferId);
        expect(h.service.list(bob.webId)[0]).toMatchObject({ phase: 'waiting-peer', metadataSubmitted: true, delivered: false, sourceAvailable: true });
        expect(h.sent).toHaveLength(1); expect(h.records.size).toBe(0); expect(h.onMessage).not.toHaveBeenCalled();
        expect(await (await h.service.readSource(result.transferId)).blob.text()).toBe('direct bytes stay local');
    });
    it('does not retain or send new bytes without local history, current view or compatible peer', async () => {
        const h = await fixture(); h.historyEnabled(false);
        expect((await h.service.send(bob.webId, file())).reason).toBe('history_disabled'); h.historyEnabled(true);
        expect((await h.service.send(bob.webId, file(), {}, { current: () => false })).reason).toBe('context_changed');
        h.peerVersion(0); expect((await h.service.send(bob.webId, file())).reason).toBe('unsupported_peer');
        expect(h.service.list(bob.webId)).toEqual([]); expect(h.sent).toHaveLength(0);
    });
    it('does not advertise or accept direct files without a data-channel implementation', async () => {
        const h = await fixture(bob, { PC: null }), value = await offer();
        expect(h.service.available()).toBe(false); expect((await h.service.send(alice.webId, file())).reason).toBe('unsupported');
        await h.incoming(value); expect((await h.service.action(value.transferId, 'accept')).reason).toBe('unsupported');
        expect(h.sessions[0].accept).not.toHaveBeenCalled(); expect(h.sent).toHaveLength(0);
    });
    it('preserves a reviewable original-conversation offer when the view changes during local admission', async () => {
        const h = await fixture(); let current = true; const put = h.store.admitOffer;
        h.store.admitOffer = async (...args) => { const row = await put(...args); current = false; return row; };
        const result = await h.service.send(bob.webId, file(), { name: 'notes.txt', mime: 'text/plain' }, { current: () => current });
        expect(result).toMatchObject({ ok: false, reason: 'context_changed', transferId: expect.any(String) });
        expect(h.sent).toHaveLength(0); expect(h.service.list(bob.webId)).toHaveLength(1); expect(h.service.list(alice.webId)).toEqual([]);
        expect((await h.service.action(result.transferId, 'retry')).ok).toBe(true); expect(h.sent).toHaveLength(1);
    });
    it('shows authenticated incoming offers without auto-accepting, and gates acceptance on local history', async () => {
        const h = await fixture(bob), value = await offer(); await h.incoming(value);
        expect(h.onOffer).toHaveBeenCalledWith(value); expect(h.sessions[0].accept).not.toHaveBeenCalled();
        expect(h.service.list(alice.webId)[0].role).toBe('recipient'); h.historyEnabled(false);
        expect((await h.service.action(value.transferId, 'accept')).reason).toBe('history_disabled');
        h.historyEnabled(true); expect((await h.service.action(value.transferId, 'accept')).ok).toBe(true);
    });
    it('commits exact local bytes and readable history before acknowledging a recipient save', async () => {
        const h = await fixture(bob), value = await offer(); await h.incoming(value);
        const options = h.sessions[0].options;
        const result = await options.commitReceived({ blob: file(), sessionId: uuid(700), current: options.current });
        expect(result).toMatchObject({ committed: true, transferId: value.transferId, digest: value.file.digest });
        expect(h.history.saveFile).toHaveBeenCalledTimes(1); expect(h.onMessage).toHaveBeenCalledTimes(1);
        expect(h.records.get(value.transferId).file).toMatchObject({ _directHash: value.file.digest, _directKind: 'file' });
        h.history.saveFile.mockResolvedValueOnce(false);
        await expect(options.commitReceived({ blob: file(), sessionId: uuid(700), current: options.current })).rejects.toThrow('not committed');
    });
    it('refuses substituted bytes even if a session adapter incorrectly requests their commit', async () => {
        const h = await fixture(bob), value = await offer(); await h.incoming(value);
        const options = h.sessions[0].options;
        await expect(options.commitReceived({ blob: new Blob(['wrong']), sessionId: uuid(700), current: options.current })).rejects.toThrow();
        expect(h.history.saveFile).not.toHaveBeenCalled(); expect(h.onMessage).not.toHaveBeenCalled();
    });
    it('keeps saved history independent of a later view and creates sender history only after exact delivery', async () => {
        const h = await fixture(), result = await h.service.send(bob.webId, file(), { name: 'notes.txt', mime: 'text/plain' });
        expect(h.records.size).toBe(0); h.sessions[0].emit({ phase: 'delivered', delivered: true });
        await vi.waitFor(() => expect(h.onMessage).toHaveBeenCalledTimes(1));
        expect(h.records.get(result.transferId).thread_id).toBe(bob.webId);
        expect(h.service.list(bob.webId)[0].historySaved).toBe(true); expect(h.service.list(alice.webId)).toEqual([]);
    });
    it('retains a delivered source for explicit local history retry without sending it again', async () => {
        const h = await fixture(); h.history.saveFile.mockResolvedValueOnce(false);
        const result = await h.service.send(bob.webId, file(), { name: 'notes.txt', mime: 'text/plain' }); h.sessions[0].emit({ phase: 'delivered', delivered: true });
        await vi.waitFor(() => expect(h.history.saveFile).toHaveBeenCalledTimes(1));
        await new Promise(resolve => setTimeout(resolve, 0)); expect((await h.service.action(result.transferId, 'history')).ok).toBe(true);
        expect(h.sent).toHaveLength(1); expect(h.service.list(bob.webId)[0].delivered).toBe(true);
    });
    it('does not confirm a local commit overtaken by a different account generation', async () => {
        const h = await fixture(bob), value = await offer(); await h.incoming(value);
        const save = h.history.saveFile.getMockImplementation(); h.history.saveFile.mockImplementation(async (...args) => { h.epoch(); return save(...args); });
        const options = h.sessions[0].options;
        await expect(options.commitReceived({ blob: file(), sessionId: uuid(700), current: options.current })).rejects.toThrow();
        expect(h.records.size).toBe(0); expect(h.onMessage).not.toHaveBeenCalled(); expect(h.service.list(alice.webId)).toEqual([]);
    });
    it('restores an advertised but unaccepted offer without posting another copy', async () => {
        const h = await fixture(), value = await offer(), scope = directFileScope(alice, bob);
        await h.store.retainSource(scope, value.transferId, value.file, file()); await h.store.putControl(scope, encodeDirectFileControl(value, { now })); await h.store.submitted(scope, value.eventId);
        expect(await h.service.restorePeer(bob.webId)).toBe(true);
        expect(h.service.list(bob.webId)[0]).toMatchObject({ metadataSubmitted: true, delivered: false }); expect(h.sent).toHaveLength(0);
    });
    it('reconstructs a receipt after reload between saving exact history and creating its control', async () => {
        const h = await fixture(bob), value = await offer(), scope = directFileScope(bob, alice);
        const received = await h.store.receiveControl(encodeDirectFileControl(value, { now }), { self: bob, authenticatedFrom: alice, receiveId: 'b'.repeat(64) });
        await h.store.ready(received.scope, value.eventId); await h.store.applied(received.scope, value.eventId);
        const accept = control(value, 'accept', { sessionId: uuid(700) });
        await h.store.putControl(scope, encodeDirectFileControl(accept, { now })); await h.store.submitted(scope, accept.eventId);
        await h.store.retainSource(scope, value.transferId, value.file, file());
        h.records.set(value.transferId, { message_id: value.transferId, thread_id: alice.webId, from_webid: alice.webId, e2e: false,
            file: { filename: value.file.name, mime_type: value.file.mime, size: value.file.size, _directHash: value.file.digest, _directKind: 'file', data_b64: btoa('direct bytes stay local') } });
        expect(await h.service.restorePeer(alice.webId)).toBe(true);
        expect(h.sessions).toHaveLength(0); expect(h.service.list(alice.webId)[0]).toMatchObject({ received: true, receiptPending: true, receiptEventId: null });
        expect((await h.service.action(value.transferId, 'retry')).ok).toBe(true);
        expect(h.sent).toHaveLength(1); expect(h.sent[0].text).toContain('"kind":"receipt"');
        expect(h.service.list(alice.webId)[0]).toMatchObject({ received: true, receiptPending: false, receiptEventId: expect.any(String) });
    });
    it('applies a late exact receipt to an interrupted sender without another reload or byte send', async () => {
        const h = await fixture(), value = await offer(), scope = directFileScope(alice, bob);
        await h.store.retainSource(scope, value.transferId, value.file, file());
        await h.store.putControl(scope, encodeDirectFileControl(value, { now })); await h.store.submitted(scope, value.eventId);
        const accept = control(value, 'accept', { sessionId: uuid(700) });
        const accepted = await h.store.receiveControl(encodeDirectFileControl(accept, { now }), { self: alice, authenticatedFrom: bob, receiveId: 'c'.repeat(64) });
        await h.store.ready(accepted.scope, accept.eventId); await h.store.applied(accepted.scope, accept.eventId);
        await h.service.restorePeer(bob.webId); expect(h.service.list(bob.webId)[0].phase).toBe('interrupted'); expect(h.sessions).toHaveLength(0);
        const receipt = control(value, 'receipt', { eventId: uuid(701), sessionId: uuid(700), digest: value.file.digest, size: value.file.size, status: 'committed' });
        await h.incoming(receipt); await vi.waitFor(() => expect(h.onMessage).toHaveBeenCalledTimes(1));
        expect(h.service.list(bob.webId)[0]).toMatchObject({ delivered: true, historySaved: true }); expect(h.sent).toHaveLength(0);
    });
    it('notifies views once when the authenticated context becomes ready', async () => {
        const onChange = vi.fn(), h = await fixture(alice, { onChange });
        h.active(false);
        vi.useFakeTimers();
        try {
            await h.service.start();
            expect(h.service.ready()).toBe(false);
            onChange.mockClear();
            await vi.advanceTimersByTimeAsync(3000);
            expect(onChange).not.toHaveBeenCalled();
            h.active(true);
            await vi.advanceTimersByTimeAsync(1000);
            expect(onChange).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(3000);
            expect(onChange).toHaveBeenCalledTimes(1);
        } finally { h.service.stop(); vi.useRealTimers(); }
    });
    it('expires an idle offer while retaining the original local source', async () => {
        const h = await fixture(), sent = await h.service.send(bob.webId, file(), { name: 'notes.txt', mime: 'text/plain' });
        vi.useFakeTimers();
        try {
            await h.service.start(); h.advance(8 * 86400000); await vi.advanceTimersByTimeAsync(5001);
            expect(h.service.list(bob.webId).find(item => item.offer.transferId === sent.transferId).phase).toBe('expired');
            expect(h.service.list(bob.webId)[0].sourceAvailable).toBe(true);
            expect(h.sessions[0].dispose).toHaveBeenCalledTimes(1);
        } finally { h.service.stop(); vi.useRealTimers(); }
    });
    it('releases only the extra transfer copy and continues reading verified history without publication', async () => {
        const h = await fixture(), result = await h.service.send(bob.webId, file(), { name: 'notes.txt', mime: 'text/plain' });
        expect((await h.service.releaseSource(result.transferId)).ok).toBe(false);
        h.sessions[0].emit({ phase: 'delivered', delivered: true }); await vi.waitFor(() => expect(h.service.list(bob.webId)[0].historySaved).toBe(true));
        expect((await h.service.usage(bob.webId)).count).toBe(1);
        expect((await h.service.releaseSource(result.transferId)).ok).toBe(true);
        expect(h.service.list(bob.webId)[0]).toMatchObject({ delivered: true, historySaved: true, retainedSource: false, sourceAvailable: true });
        expect(await (await h.service.readSource(result.transferId)).blob.text()).toBe('direct bytes stay local');
        expect((await h.service.usage(bob.webId)).count).toBe(0); expect(h.sent).toHaveLength(1);
    });
    it('requires exact reselection after releasing an ended source with no history copy', async () => {
        const h = await fixture(), result = await h.service.send(bob.webId, file(), { name: 'notes.txt', mime: 'text/plain' });
        await h.service.action(result.transferId, 'cancel'); expect((await h.service.releaseSource(result.transferId)).ok).toBe(true);
        const before = h.service.list(bob.webId)[0].offer;
        expect((await h.service.reselect(result.transferId, new Blob(['x'.repeat(file().size)]))).reason).toBe('source_changed');
        expect((await h.service.usage(bob.webId)).count).toBe(0);
        expect((await h.service.reselect(result.transferId, new File(['direct bytes stay local'], 'renamed.txt', { type: 'application/octet-stream' }))).ok).toBe(true);
        expect(h.service.list(bob.webId)[0]).toMatchObject({ phase: 'cancelled', sourceAvailable: true, retainedSource: true });
        expect(h.service.list(bob.webId)[0].offer).toEqual(before); expect(h.sent).toHaveLength(1); expect(h.records.size).toBe(0);
    });
    it('fences a late reselection when the initiating view or account changes', async () => {
        const h = await fixture(), result = await h.service.send(bob.webId, file());
        await h.service.action(result.transferId, 'cancel'); await h.service.releaseSource(result.transferId);
        let current = true; const selected = file(), read = selected.arrayBuffer.bind(selected);
        selected.arrayBuffer = async () => { current = false; return read(); };
        expect((await h.service.reselect(result.transferId, selected, { current: () => current })).reason).toBe('context_changed');
        expect((await h.service.usage(bob.webId)).count).toBe(0);
        const other = file(), readOther = other.arrayBuffer.bind(other); other.arrayBuffer = async () => { h.epoch(); return readOther(); };
        expect((await h.service.reselect(result.transferId, other)).reason).toBe('context_changed'); expect(h.service.list(bob.webId)).toEqual([]);
    });
    it('preserves a source after a refused removal and never discards a pending completion receipt', async () => {
        const h = await fixture(), result = await h.service.send(bob.webId, file());
        h.sessions[0].emit({ phase: 'delivered', delivered: true }); await vi.waitFor(() => expect(h.service.list(bob.webId)[0].historySaved).toBe(true));
        h.sessions[0].emit({ receiptPending: true }); expect((await h.service.releaseSource(result.transferId)).ok).toBe(false);
        h.sessions[0].emit({ receiptPending: false }); h.store.removeSource = vi.fn(async () => { throw Error('refused'); });
        expect((await h.service.releaseSource(result.transferId)).reason).toBe('storage_failed');
        expect(h.service.list(bob.webId)[0].retainedSource).toBe(true); expect((await h.service.usage(bob.webId)).count).toBe(1);
    });
    it('does not trust substituted history bytes after the transfer cache is removed', async () => {
        const h = await fixture(), result = await h.service.send(bob.webId, file());
        h.sessions[0].emit({ phase: 'delivered', delivered: true }); await vi.waitFor(() => expect(h.service.list(bob.webId)[0].historySaved).toBe(true));
        await h.service.releaseSource(result.transferId); h.records.get(result.transferId).file.data_b64 = btoa('x'.repeat(file().size));
        expect(await h.service.readSource(result.transferId)).toBe(null); expect(h.service.list(bob.webId)[0].sourceAvailable).toBe(false);
        expect(h.sent).toHaveLength(1);
    });
    it('rechecks the promised history copy before deleting an extra transfer copy', async () => {
        const h = await fixture(), result = await h.service.send(bob.webId, file());
        h.sessions[0].emit({ phase: 'delivered', delivered: true }); await vi.waitFor(() => expect(h.service.list(bob.webId)[0].historySaved).toBe(true));
        h.records.clear(); expect((await h.service.releaseSource(result.transferId)).reason).toBe('source_missing');
        expect((await h.service.usage(bob.webId)).count).toBe(1); expect(h.service.list(bob.webId)[0].historySaved).toBe(false);
    });
    it('distinguishes a full metadata journal from source-cache capacity without publishing an orphan', async () => {
        const h = await fixture(); h.store.admitOffer = async () => { const error = Error('full'); error.code = 'control_full'; throw error; };
        expect((await h.service.send(bob.webId, file())).reason).toBe('control_full');
        expect((await h.service.usage(bob.webId)).count).toBe(0); expect(h.service.list(bob.webId)).toEqual([]); expect(h.sent).toHaveLength(0);
    });
    it('does not create a new cancellation while an explicitly confirmed cache removal is pending', async () => {
        const h = await fixture(), result = await h.service.send(bob.webId, file());
        h.sessions[0].emit({ phase: 'failed' }); let remove;
        const original = h.store.removeSource;
        h.store.removeSource = async (...args) => { await new Promise(resolve => { remove = resolve; }); return original(...args); };
        const pending = h.service.releaseSource(result.transferId);
        await vi.waitFor(() => expect(remove).toBeTypeOf('function'));
        expect((await h.service.action(result.transferId, 'cancel')).reason).toBe('unavailable');
        expect(h.service.list(bob.webId)[0]).toMatchObject({ removingSource: true, phase: 'failed' });
        remove(); expect((await pending).ok).toBe(true); expect(h.service.list(bob.webId)[0].removingSource).toBe(false);
    });
    it('reports specific refusal reasons for blocked peers, unreachable peers, v1-only peers on >2 MiB, and >2 TiB files', async () => {
        let allowed = false;
        const h = await fixture(alice, { isPeerAllowed: () => allowed, resolvePeer: async () => ({ version: 0, reason: 'peer_unavailable' }) });
        expect((await h.service.send(bob.webId, file())).reason).toBe('peer_blocked');
        allowed = true;
        const overMax = { size: 2 * 1024 * 1024 * 1024 * 1024 + 1 };
        Object.setPrototypeOf(overMax, Blob.prototype);
        expect((await h.service.send(bob.webId, overMax)).reason).toBe('file_too_large');
        expect((await h.service.send(bob.webId, file())).reason).toBe('peer_unavailable');
        expect(h.sent).toHaveLength(0);

        const v1Only = await fixture(alice);
        expect((await v1Only.service.send(bob.webId, new Blob([new Uint8Array(2 * 1024 * 1024 + 16)], { type: 'application/zip' }), { name: 'big.zip', mime: 'application/zip' })).reason).toBe('stream_unsupported_peer');
        expect(v1Only.sent).toHaveLength(0);
    });
    it('lets a reloaded sender locate its original large file and serve it again', async () => {
        const h = await fixture(alice, {
            resolvePeer: async peerWebId => ({ version: 1, resumeVersion: 1, availabilityVersion: 1, streamVersion: 1, principal: peerWebId === bob.webId ? bob : alice }),
        });
        const bytes = new Uint8Array(2 * 1024 * 1024 + 4096); for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
        const sent = await h.service.send(bob.webId, new Blob([bytes], { type: 'application/zip' }), { name: 'archive.zip', mime: 'application/zip' });
        expect(sent.ok).toBe(true);
        h.service.stop(); expect(await h.service.restorePeer(bob.webId)).toBe(true);
        const restored = h.service.list(bob.webId).find(item => item.offer.transferId === sent.transferId);
        expect(restored).toMatchObject({ role: 'sender', sourceAvailable: false });
        expect(await h.service.readSource(sent.transferId)).toBeNull();
        const changed = bytes.slice(); changed[100] ^= 1;
        expect(await h.service.reselect(sent.transferId, new Blob([changed]))).toEqual({ ok: false, reason: 'source_changed' });
        expect(await h.service.reselect(sent.transferId, new Blob([bytes]))).toEqual({ ok: true });
        expect(h.service.list(bob.webId).find(item => item.offer.transferId === sent.transferId).sourceAvailable).toBe(true);
        const source = await h.service.readSource(sent.transferId);
        expect(new Uint8Array(await source.blob.arrayBuffer())).toEqual(bytes);
    });

    it('opens every DM stream download at its OPFS name without a save picker', async () => {
        const opened = [];
        const h = await fixture(bob, { PC: class {}, createStreamSink: async options => { opened.push(options); return { write() {}, close() {} }; } });
        const picker = vi.fn();
        vi.stubGlobal('showSaveFilePicker', picker);
        try {
            const value = directFileControl({
                v: 4, kind: 'stream-offer', eventId: uuid(1601), transferId: uuid(1602),
                conversationId: await directFileConversation(alice, bob), from: alice, to: bob, createdAt: now, expiresAt: now + 3600000,
                file: directStreamManifest({ name: 'big.zip', mime: 'application/zip', size: 3 * 1024 * 1024, blockSize: 1024 * 1024, blockCount: 3, rootDigest: 'd'.repeat(64), kind: 'file', spoiler: false }),
            }, { now });
            await h.incoming(value);
            expect((await h.service.action(value.transferId, 'accept')).ok).toBe(true);
            const open = h.sessions.at(-1).options.openStreamSink;
            await open({ offer: value, startOffset: 0 });
            await open({ offer: value, startOffset: 2 * 1024 * 1024 });
            expect(picker).not.toHaveBeenCalled();
            expect(opened).toEqual([
                { fileName: value.transferId, startOffset: 0, expectedSize: 3 * 1024 * 1024 },
                { fileName: value.transferId, startOffset: 2 * 1024 * 1024, expectedSize: 3 * 1024 * 1024 },
            ]);
        } finally { vi.unstubAllGlobals(); }
    });

    it('removes a received large file from this device on request', async () => {
        const h = await fixture(bob, { PC: class {} });
        const size = 2 * 1024 * 1024 + 10;
        const value = directFileControl({
            v: 4, kind: 'stream-offer', eventId: uuid(1501), transferId: uuid(1502),
            conversationId: await directFileConversation(alice, bob), from: alice, to: bob, createdAt: now, expiresAt: now + 3600000,
            file: directStreamManifest({ name: 'big.zip', mime: 'application/zip', size, blockSize: 1024 * 1024, blockCount: 3, rootDigest: 'c'.repeat(64), kind: 'file', spoiler: false }),
        }, { now });
        const files = new Map([[`${value.transferId}-big.zip`, new Blob([new Uint8Array(size)])]]);
        const dir = {
            async getFileHandle(name) { if (!files.has(name)) throw Object.assign(Error('missing'), { name: 'NotFoundError' }); return { getFile: async () => files.get(name) }; },
            async removeEntry(name) { if (!files.delete(name)) throw Object.assign(Error('missing'), { name: 'NotFoundError' }); },
        };
        vi.stubGlobal('navigator', { storage: { getDirectory: async () => dir } });
        try {
            await h.incoming(value);
            expect((await h.service.action(value.transferId, 'accept')).ok).toBe(true);
            await h.store.streams.begin({ offer: value, self: bob, sessionId: uuid(1503) });
            await h.store.streams.complete({ offer: value, self: bob, sessionId: uuid(1503) });
            h.sessions.at(-1).emit({ phase: 'saved', received: true });
            const before = h.service.list(alice.webId).find(item => item.offer.transferId === value.transferId);
            expect(before).toMatchObject({ phase: 'saved', sourceAvailable: true, stream: true, role: 'recipient' });
            expect(canReleaseDirectSource(before)).toBe(true);
            expect(await h.service.releaseSource(value.transferId)).toEqual({ ok: true });
            expect(files.size).toBe(0);
            expect(await h.store.streams.load({ offer: value, self: bob })).toBeNull();
            const after = h.service.list(alice.webId).find(item => item.offer.transferId === value.transferId);
            expect(after).toMatchObject({ phase: 'saved', sourceAvailable: false });
            expect(canReleaseDirectSource(after)).toBe(false);
            expect(await h.service.readSource(value.transferId)).toBeNull();
        } finally { vi.unstubAllGlobals(); }
    });

    it('stops claiming a saved large file that was cleared or cut short before a reload', async () => {
        for (const [mode, idBase] of [['missing', 1701], ['damaged', 1711]]) {
            const h = await fixture(bob, { PC: class {} });
            const size = 2 * 1024 * 1024 + 10;
            const value = directFileControl({
                v: 4, kind: 'stream-offer', eventId: uuid(idBase), transferId: uuid(idBase + 1),
                conversationId: await directFileConversation(alice, bob), from: alice, to: bob, createdAt: now, expiresAt: now + 3600000,
                file: directStreamManifest({ name: 'big.zip', mime: 'application/zip', size, blockSize: 1024 * 1024, blockCount: 3, rootDigest: 'c'.repeat(64), kind: 'file', spoiler: false }),
            }, { now });
            const name = `${value.transferId}-big.zip`;
            const files = new Map([[name, new Blob([new Uint8Array(size)])]]);
            const dir = {
                async getFileHandle(entry) { if (!files.has(entry)) throw Object.assign(Error('missing'), { name: 'NotFoundError' }); return { getFile: async () => files.get(entry) }; },
                async removeEntry(entry) { if (!files.delete(entry)) throw Object.assign(Error('missing'), { name: 'NotFoundError' }); },
            };
            vi.stubGlobal('navigator', { storage: { getDirectory: async () => dir } });
            try {
                await h.incoming(value);
                expect((await h.service.action(value.transferId, 'accept')).ok).toBe(true);
                await h.store.streams.begin({ offer: value, self: bob, sessionId: uuid(idBase + 2) });
                await h.store.streams.complete({ offer: value, self: bob, sessionId: uuid(idBase + 2) });
                h.sessions.at(-1).emit({ phase: 'saved', received: true });
                if (mode === 'missing') files.delete(name); else files.set(name, new Blob([new Uint8Array(10)]));
                h.service.stop(); expect(await h.service.restorePeer(alice.webId)).toBe(true);
                const item = h.service.list(alice.webId).find(row => row.offer.transferId === value.transferId);
                expect(item).toMatchObject({ sourceAvailable: false, stream: true });
                expect(await h.store.streams.load({ offer: value, self: bob })).toBeNull();
                expect(files.has(name)).toBe(false); // a short copy is removed, not left behind
            } finally { vi.unstubAllGlobals(); }
        }
    });

    it('admits >2 MiB files via v4 stream-offer to streamVersion=1 peers without copying file bytes into IndexedDB', async () => {
        const h = await fixture(alice, {
            resolvePeer: async peerWebId => ({ version: 1, resumeVersion: 1, availabilityVersion: 1, streamVersion: 1, principal: peerWebId === bob.webId ? bob : alice }),
        });
        const largeBlob = new Blob([new Uint8Array(2 * 1024 * 1024 + 4096).fill(0x5a)], { type: 'application/zip' });
        const result = await h.service.send(bob.webId, largeBlob, { name: 'archive.zip', mime: 'application/zip' });
        expect(result.ok).toBe(true);
        expect((await h.service.usage(bob.webId)).count).toBe(0); // Zero IndexedDB copy of file bytes!
        const item = h.service.list(bob.webId)[0];
        expect(item.offer).toMatchObject({ v: 4, kind: 'stream-offer' });
        expect(item.offer.file).toMatchObject({ name: 'archive.zip', size: largeBlob.size, blockCount: 3 });
        expect((await h.service.readSource(result.transferId))?.blob).toBe(largeBlob);
    });
});

describe('same-gateway dual-identity direct files', () => {
    it('stamps localWebId when sending to a same-gateway peer and refuses self-send', async () => {
        const gwSelf = { webId: ed25519PubToDid(new Uint8Array(32).fill(9)), deviceId: alice.deviceId };
        const h = await fixture(gwSelf, {
            localWebId: alice.webId,
            resolvePeer: async peerWebId => ({ version: 1, resumeVersion: 1, availabilityVersion: 1, sameGateway: true,
                principal: peerWebId === bob.webId ? bob : { webId: alice.webId, deviceId: alice.deviceId } }),
        });
        expect(await h.service.send(alice.webId, file(), { name: 'self.txt', mime: 'text/plain' })).toEqual({ ok: false, reason: 'unsupported_peer' });
        const sent = await h.service.send(bob.webId, file(), { name: 'same-gw.txt', mime: 'text/plain' });
        expect(sent.ok).toBe(true);
        const decoded = decodeDirectFileControl(h.sent[0].text);
        expect(decoded.from).toEqual({ webId: alice.webId, deviceId: alice.deviceId });
        expect(decoded.to).toEqual(bob);
        expect(h.service.list(bob.webId)[0]).toMatchObject({ role: 'sender', offer: { transferId: sent.transferId } });
    });

    it('accepts an incoming same-gateway offer addressed to localWebId', async () => {
        const gwBob = { webId: ed25519PubToDid(new Uint8Array(32).fill(9)), deviceId: bob.deviceId };
        const h = await fixture(gwBob, { localWebId: bob.webId });
        const value = await offer();
        const row = await h.store.receiveControl(encodeDirectFileControl(value, { now }), { self: bob, authenticatedFrom: alice, receiveId: 'd'.repeat(64) });
        await h.store.ready(row.scope, row.id);
        await h.service.restorePeer(alice.webId);
        expect(h.service.list(alice.webId)).toHaveLength(1);
        expect(h.service.list(alice.webId)[0]).toMatchObject({ role: 'recipient', offer: { transferId: value.transferId } });
    });
});
