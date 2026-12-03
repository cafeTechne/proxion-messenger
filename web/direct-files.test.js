import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createDirectFiles } from './direct-files.js';
import { createDirectFileStore } from './direct-file-store.js';
import { encodeDirectFileControl, directFileScope } from './direct-file-protocol.js';
import { alice, bob, now, uuid, offer, control } from './scripts/direct-file-fixtures.mjs';

const live = [];
afterEach(() => live.splice(0).forEach(service => service.stop()));
async function fixture(self = alice, { PC = class {} } = {}) {
    const store = createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange }), sessions = [], records = new Map(), callbacks = [], queue = [];
    let epoch = 1, enabled = true, active = true, peerVersion = 1, clock = now;
    const sent = [], transport = {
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
        const { offer: value } = options, sender = value.from.webId === self.webId;
        let state = { offer: value, self, peer: sender ? value.to : value.from, role: sender ? 'sender' : 'recipient', phase: 'waiting-peer',
            metadataSubmitted: false, bytes: 0, sessionId: null, delivered: false, received: false, events: [] };
        const issued = new Set(), emit = extra => { state = { ...state, ...extra }; options.onState(state); };
        const session = { options, snapshot: () => state, authorizes: control => issued.has(control.eventId),
            announce: async () => { const result = await options.publish(value); if (result.ok) emit({ metadataSubmitted: true }); return result.ok; },
            accept: vi.fn(async () => { emit({ phase: 'connecting', sessionId: uuid(700) }); return true; }),
            decline: async () => { emit({ phase: 'declined' }); return true; }, cancel: async () => { emit({ phase: 'cancelled' }); return true; },
            receive: async control => { emit({ events: [...state.events, control.eventId] }); return true; },
            dispose: vi.fn(() => { emit({ disposed: true }); }), emit,
            retryCommit: vi.fn(async () => true), retryReceipt: vi.fn(async () => true),
        };
        sessions.push(session); return session;
    }
    const onMessage = vi.fn(), onOffer = vi.fn();
    const service = createDirectFiles({ getContext: () => ({ ready: active, self, epoch, pub: 'A'.repeat(43), historyEnabled: enabled }),
        store, transport, history, now: () => clock, PC, sessionFactory, onMessage, onOffer,
        resolvePeer: async peerWebId => ({ version: peerVersion, principal: peerWebId === bob.webId ? bob : alice }) });
    live.push(service);
    async function incoming(control) {
        const row = await store.receiveControl(encodeDirectFileControl(control, { now }), { self, authenticatedFrom: control.from, receiveId: 'a'.repeat(64) });
        await store.ready(row.scope, row.id); queue.push({ ...row, control }); await service.drain();
    }
    return { service, store, sessions, records, sent, transport, history, onMessage, onOffer, incoming,
        epoch: () => { epoch++; }, historyEnabled: value => { enabled = value; }, active: value => { active = value; }, peerVersion: value => { peerVersion = value; }, advance: ms => { clock += ms; } };
}
const file = () => new Blob(['direct bytes stay local'], { type: 'text/plain' });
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
});
