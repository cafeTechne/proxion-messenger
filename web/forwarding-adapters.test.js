import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { nativeMessageRef } from './native-message-ref.js';
import { DM_ASSET_PREFIX } from './dm-attachments.js';
import { ROOM_ASSET_PREFIX } from './room-attachments.js';
import { isDmPeerWebId } from './webdm.js';
const source = readFileSync(new URL('./main.js', import.meta.url), 'utf8');
function extract(name, dependencies) {
    const start = source.search(new RegExp('        (?:async )?function ' + name + '\\('));
    if (start < 0) throw Error('Missing forwarding adapter');
    const tail = source.slice(start), declaration = tail.slice(0, /^        }\r?$/m.exec(tail).index + 9);
    return new Function(...Object.keys(dependencies), declaration + '; return ' + name)(...Object.values(dependencies));
}
describe('actual source classification adapter', () => {
    function fixture(message, overrides = {}) {
        const context = { threadId: 'ab', selfWebId: 'did:key:alice', peerWebId: 'did:key:bob' };
        return extract('_forwardSource', { messageMap: { [message.message_id]: message }, selfWebId: context.selfWebId,
            selfPubHex: '', isSealedCopy: () => false, isUndecryptable: () => false,
            _isPodDmView: () => false, _isPodRoomView: () => false, nativeMessageRef,
            _nativeEditContext: () => context, dmHistoryEnabled: () => true, _nativeDirect: true,
            transport: { mode: 'desktop' },
            DM_ASSET_PREFIX, ROOM_ASSET_PREFIX, ...overrides });
    }
    const view = { id: 'ab', type: 'dm', peerWebid: 'did:key:bob' };
    const native = { message_id: 'native:did:key:bob:file-1', thread_id: 'ab', from_webid: 'did:key:bob', content: 'file', file: { size: 1 } };
    it('requires an authenticated native reference and refuses deleted, foreign and unavailable files', () => {
        expect(fixture(native)(native.message_id, view)).toMatchObject({ kind: 'native-file', ref: { author: 'peer', id: 'file-1' } });
        for (const message of [{ ...native, deleted: true }, { ...native, from_webid: 'did:key:mallory' },
            { ...native, thread_id: 'other' }, { ...native, file: { size: 1, unavailable: true } }]) {
            expect(fixture(message)(message.message_id, view)).toBeNull();
        }
    });
    it('does not turn malformed/private asset manifests or unverified pod sources into text copies', () => {
        for (const content of [DM_ASSET_PREFIX + '{}', ROOM_ASSET_PREFIX + '{}', '[proxion-room-direct-file:v1]{}', '[proxion-direct-file:v1]{}']) {
            const message = { message_id: 'text', thread_id: 'ab', from_webid: 'did:key:bob', content };
            expect(fixture(message)(message.message_id, view)).toBeNull();
        }
        const message = { message_id: 'text', thread_id: 'ab', from_webid: 'https://bob.example/#me', content: 'hello' };
        expect(fixture(message, { _isPodDmView: () => true })(message.message_id, view)).toBeNull();
        message.sender_verified = true;
        expect(fixture(message, { _isPodDmView: () => true })(message.message_id, view).kind).toBe('text');
    });
    it('offers forwarding while the authenticated direct-file journal is still restoring', () => {
        const message = { message_id: 'direct-file', thread_id: 'ab', from_webid: 'https://bob.example/#me', content: 'voice.webm', sender_verified: true,
            file: { _directHash: 'a'.repeat(64), _directKind: 'voice' } };
        const dependencies = { _isPodDmView: () => true, _directFileProtocolEnabled: true, _browserDmFileMode: 'direct', transport: { mode: 'web' }, _browserDirectFiles: { has: () => false } };
        expect(fixture(message, dependencies)(message.message_id, view))
            .toMatchObject({ kind: 'direct-file', digest: 'a'.repeat(64) });
        expect(fixture(message, { ...dependencies, _browserDmFileMode: 'paused' })(message.message_id, view)).toBeNull();
    });
});
describe('direct-file forwarding restoration', () => {
    const direct = { kind: 'direct-file', messageId: 'file', peerWebId: 'https://bob.example/profile/card#me', digest: 'a'.repeat(64) };
    it('waits for authoritative restoration before reading exact local bytes', async () => {
        let restore; const copy = { blob: new Blob(['verified bytes']), file: { digest: direct.digest }, current: () => true };
        const files = { restoreTransfer: vi.fn(() => new Promise(resolve => { restore = resolve; })), readSource: vi.fn(async () => copy) };
        const load = extract('_loadForwardSource', { _browserDirectFiles: files }), pending = load(direct, () => true);
        expect(files.readSource).not.toHaveBeenCalled(); restore(true);
        expect(await pending).toEqual({ blob: copy.blob, metadata: copy.file }); expect(files.restoreTransfer).toHaveBeenCalledWith(direct.peerWebId, direct.messageId);
    });
    it('does not read or forward bytes after the view changed during restoration', async () => {
        let restore, current = true;
        const files = { restoreTransfer: () => new Promise(resolve => { restore = resolve; }), readSource: vi.fn() };
        const pending = extract('_loadForwardSource', { _browserDirectFiles: files })(direct, () => current);
        current = false; restore(true); expect(await pending).toBe(null); expect(files.readSource).not.toHaveBeenCalled();
    });
    it('refuses a restored source whose manifest differs from the displayed file', async () => {
        const files = { restoreTransfer: async () => true, readSource: async () => ({ blob: new Blob(['other']), file: { digest: 'b'.repeat(64) }, current: () => true }) };
        expect(await extract('_loadForwardSource', { _browserDirectFiles: files })(direct, () => true)).toBe(null);
    });
});
describe('actual private destination send adapter', () => {
    function fixture(overrides = {}) {
        const deps = { activeView: { id: 'ac', type: 'dm', peerWebid: 'did:key:carol' }, selfWebId: 'did:key:alice', clientDid: 'did:key:alice',
            _outgoingScope: () => 'alice', _outgoingGeneration: () => 1, _requireDmKey: vi.fn(async () => {}),
            identity: { devicesForPeer: () => [] }, isE2EEnabled: () => true, _ownDevicesForSend: async () => [],
            cachedPeerPub: () => 'C'.repeat(43), myX25519PubB64u: () => 'A'.repeat(43), _bridgeActorForSend: () => null,
            _dmOutbox: { queue: vi.fn(async () => {}), send: vi.fn(async () => false) },
            appStorage: { getItem: () => 'Alice' }, sendStatus: { track: vi.fn() }, renderMessage: vi.fn(),
            _nativeEditContext: () => ({ peerWebId: 'did:key:carol' }), dmHistoryEnabled: () => true,
            _nativeDirectTarget: () => true,
            _sendNativeDirectAttachment: vi.fn(async () => ({ ok: true })),
            transport: { mode: 'desktop' },
            ...overrides };
        deps._queueDmText = extract('_queueDmText', deps);
        return { deps, send: extract('_sendForwardCopy', deps) };
    }
    const request = () => ({ id: 'copy', source: { kind: 'text', ref: 'do-not-copy-source-reference' }, payload: { text: 'copied body' },
        target: { id: 'ac', type: 'dm', peerWebId: 'did:key:carol' }, current: () => true, onAdmitted: vi.fn() });
    it('queues an independently authored encrypted send without inheriting source identity or reply', async () => {
        const h = fixture(), r = request(); expect(await h.send(r)).toEqual({ queued: true });
        const job = h.deps._dmOutbox.queue.mock.calls[0][0];
        expect(job.id).toBe('copy'); expect(job.entries[0].peerId).toBe('did:key:carol');
        expect(job.record).toMatchObject({ message_id: 'copy', thread_id: 'ac', from_webid: 'did:key:alice', content: 'copied body' });
        expect(job.record.reply_to_id).toBeUndefined(); expect(job.record.native_ref).toBeUndefined();
        expect(job.route).toEqual({ cmd: 'send_dm', cert_id: 'ac' }); expect(r.onAdmitted).toHaveBeenCalledOnce();
    });
    it('refuses a private copy even if normal messaging would allow explicit plaintext opt-in', async () => {
        const h = fixture({ isE2EEnabled: () => false });
        await expect(h.send(request())).rejects.toThrow('requires encryption'); expect(h.deps._dmOutbox.queue).not.toHaveBeenCalled();
    });
    it('sends native-file bytes device-to-device without touching the DM outbox', async () => {
        const h = fixture(), r = request(); r.source.kind = 'native-file';
        r.payload = { blob: new Blob(['bytes']), metadata: { name: 'file.txt', mime: 'text/plain' } };
        expect(await h.send(r)).toEqual({ queued: true });
        expect(h.deps._sendNativeDirectAttachment).toHaveBeenCalledWith(r.payload.blob, r.payload.metadata,
            expect.objectContaining({ view: h.deps.activeView }));
        expect(r.onAdmitted).toHaveBeenCalledOnce();
        expect(h.deps._dmOutbox.queue).not.toHaveBeenCalled();
    });
    it('refuses a mismatched destination before admission or key spend', async () => {
        const h = fixture(), r = request(); r.target.peerWebId = 'did:key:mallory';
        expect(await h.send(r)).toBeUndefined(); expect(h.deps._requireDmKey).not.toHaveBeenCalled();
        expect(h.deps._dmOutbox.queue).not.toHaveBeenCalled(); expect(h.deps._sendNativeDirectAttachment).not.toHaveBeenCalled();
    });
});

describe('zero-pod-upload room-direct-file and direct-file cross-destination forwarding (R563-02)', () => {
    it('classifies room-direct-file only when locally retained/hydrated and at least one direct destination mode is active', () => {
        const roomView = { id: 'room-a', type: 'local_room' };
        const msg = {
            message_id: 'msg-room-1', thread_id: 'room-a', from_webid: 'https://bob.example/#me',
            content: '[proxion-room-direct-file:v1]{"kind":"room-offer"}', sender_verified: true,
            file: { _roomDirectId: 'tx-room-1', _podHash: 'c'.repeat(64), filename: 'spec.pdf' },
        };
        const baseDeps = {
            messageMap: { [msg.message_id]: msg }, selfWebId: 'https://alice.example/#me', selfPubHex: '',
            isSealedCopy: () => false, isUndecryptable: () => false, _isPodDmView: () => false, _isPodRoomView: () => true,
            nativeMessageRef, _nativeEditContext: () => null, dmHistoryEnabled: () => true, _nativeDirect: false,
            DM_ASSET_PREFIX, ROOM_ASSET_PREFIX, transport: { mode: 'web' },
            _browserDmFileMode: 'direct', _browserRoomFileMode: 'direct',
            _browserRoomDirect: { hasLocalSource: vi.fn(() => true) },
        };
        const sourceFor = deps => extract('_forwardSource', deps)(msg.message_id, roomView);
        expect(sourceFor(baseDeps)).toMatchObject({ kind: 'room-direct-file', transferId: 'tx-room-1', digest: 'c'.repeat(64) });
        expect(sourceFor({ ...baseDeps, _browserRoomDirect: { hasLocalSource: () => false } })).toBeNull();
        expect(sourceFor({ ...baseDeps, _browserDmFileMode: 'paused', _browserRoomFileMode: 'paused' })).toBeNull();
        expect(sourceFor({ ...baseDeps, _browserDmFileMode: 'paused', _browserRoomFileMode: 'direct' }))
            .toMatchObject({ kind: 'room-direct-file' });
    });

    it('filters DM and Solid room forward targets independently according to _browserDmFileMode and _browserRoomFileMode', () => {
        const rows = [
            { id: 'nav-room-b', dataset: { name: 'Engineering' } },
            { id: 'nav-https://carol.example/profile/card#me', dataset: {} },
        ];
        const targetsFor = (dmMode, roomMode) => extract('_forwardTargets', {
            document: { querySelectorAll: () => rows },
            _referenceConversation: ({ thread_id }) => thread_id === 'room-b'
                ? { id: 'room-b', type: 'local_room' }
                : { id: thread_id, type: 'local_dm', peerWebid: thread_id },
            localDmPeers: { 'https://carol.example/profile/card#me': { peer_webid: 'https://carol.example/profile/card#me', display_name: 'Carol' } },
            peerDidToCertId: {}, hiddenDms: new Set(), blocks: { isBlocked: () => false },
            isDmPeerWebId, resolvePeerName: () => 'Carol', dmFallbackName: () => 'Carol',
            _threadNames: { 'room-b': 'Engineering' }, t: (k, v) => `${k}:${v?.name || ''}`,
            transport: { mode: 'web' }, _browserDmFileMode: dmMode, _browserRoomFileMode: roomMode,
            _browserRoomDirect: {}, _isPodRoomView: target => target.id === 'room-b', _isSealedNativeRoom: () => false,
        })({ kind: 'room-direct-file' });

        expect(targetsFor('direct', 'direct').map(t => t.id)).toEqual(['room-b', 'https://carol.example/profile/card#me']);
        expect(targetsFor('direct', 'legacy').map(t => t.id)).toEqual(['https://carol.example/profile/card#me']);
        expect(targetsFor('direct', 'paused').map(t => t.id)).toEqual(['https://carol.example/profile/card#me']);
        expect(targetsFor('paused', 'direct').map(t => t.id)).toEqual(['room-b']);
        expect(targetsFor('paused', 'paused')).toEqual([]);
    });

    it('verifies room-direct-file source digest and forwards into either Solid rooms or WebID DMs via direct offers', async () => {
        const blob = new Blob(['verified-room-bytes'], { type: 'text/plain' });
        const goodRuntime = {
            readSource: vi.fn(async () => ({ blob, digest: 'd'.repeat(64), file: { name: 'note.txt', mime: 'text/plain' }, current: () => true })),
            offerFile: vi.fn(async () => ({ ok: true, transferId: 'new-room-tx' })),
        };
        const badRuntime = {
            readSource: vi.fn(async () => ({ blob, digest: 'e'.repeat(64), file: { name: 'note.txt', mime: 'text/plain' }, current: () => true })),
        };
        const roomSrc = { kind: 'room-direct-file', transferId: 'tx-1', messageId: 'm-1', digest: 'd'.repeat(64) };
        const loaded = await extract('_loadForwardSource', { _browserRoomDirect: goodRuntime })(roomSrc, () => true);
        expect(loaded).toEqual({ blob, metadata: { name: 'note.txt', mime: 'text/plain' } });
        expect(await extract('_loadForwardSource', { _browserRoomDirect: badRuntime })(roomSrc, () => true)).toBeNull();

        const onAdmittedRoom = vi.fn();
        const sendToRoom = extract('_sendForwardCopy', {
            activeView: { id: 'room-b', type: 'local_room' },
            transport: { mode: 'web' },
            _isPodRoomView: () => true,
            _browserRoomFileMode: 'direct',
            _browserRoomDirect: goodRuntime,
        });
        expect(await sendToRoom({
            id: 'copy-room', source: { kind: 'direct-file' }, payload: loaded,
            target: { id: 'room-b', type: 'local_room' }, current: () => true, onAdmitted: onAdmittedRoom,
        })).toEqual({ queued: true });
        expect(goodRuntime.offerFile).toHaveBeenCalledWith('room-b', blob, loaded.metadata, expect.objectContaining({ current: expect.any(Function) }));
        expect(onAdmittedRoom).toHaveBeenCalledOnce();

        const dmDirect = { send: vi.fn(async (_peer, _b, _m, opts) => { opts.onAdmitted(); return { ok: true, transferId: opts.transferId }; }) };
        const onAdmittedDm = vi.fn();
        const sendToDm = extract('_sendForwardCopy', {
            activeView: { id: 'https://carol.example/profile/card#me', type: 'local_dm', peerWebid: 'https://carol.example/profile/card#me' },
            _directFileProtocolEnabled: true,
            _browserDmFileMode: 'direct',
            _browserDirectFiles: dmDirect,
            isDmPeerWebId,
            _podUpdateDmIndex: vi.fn(async () => {}),
            _directFileError: vi.fn(),
        });
        expect(await sendToDm({
            id: 'copy-dm', source: roomSrc, payload: loaded,
            target: { id: 'https://carol.example/profile/card#me', type: 'local_dm', peerWebId: 'https://carol.example/profile/card#me' },
            current: () => true, onAdmitted: onAdmittedDm,
        })).toEqual({ queued: true });
        expect(dmDirect.send).toHaveBeenCalledWith('https://carol.example/profile/card#me', blob, loaded.metadata, expect.objectContaining({ transferId: 'copy-dm' }));
        expect(onAdmittedDm).toHaveBeenCalledOnce();
    });
});
