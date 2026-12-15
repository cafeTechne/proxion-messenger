import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { captureMediaTarget } from './media.js';
const source = readFileSync(new URL('./main.js', import.meta.url), 'utf8');
function declaration(name) {
    const start = source.indexOf('async function ' + name + '(');
    const tail = source.slice(start), end = /^        }\r?$/m.exec(tail);
    return tail.slice(0, end.index + end[0].length);
}
function fixture(overrides = {}) {
    let session = 'one';
    const deps = {
        activeView: { type: 'local_room', id: 'first' }, socket: { readyState: 1 },
        _isPodRoomView: () => false, _isSealedNativeRoom: () => false, _roomMedia: { send: vi.fn() },
        _isPodDmView: () => false, _dmMedia: { send: vi.fn() },
        dmHistoryEnabled: () => true,
        _webRoomSessionId: () => session, _conversationSupports: () => true,
        captureMediaTarget, showToast: vi.fn(), t: key => key,
        needsDownscale: () => false, downscaleImage: vi.fn(), _preparePhoto: async file => file, measureMedia: vi.fn(async () => null),
        secondary: { mustSeal: () => false },
        attachmentBlockReason: () => null, confirmAttachment: vi.fn(async () => ({ ok: true })),
        transport: { mode: 'gateway' },
        _nativeDirectTarget: () => false,
        _sendNativeDirectAttachment: vi.fn(async () => ({ ok: true })),
        _sendNativeRoomAttachment: vi.fn(async () => ({ ok: true })),
        ...overrides,
    };
    const app = new Function(...Object.keys(deps), `${declaration('sendAttachmentFile')}\n${declaration('confirmAndSend')}\nreturn {
        sendAttachmentFile, confirmAndSend, setView(view) { activeView = view; }, setSocket(value) { socket = value; }
    };`)(...Object.values(deps));
    const file = { name: 'photo.png', type: 'image/png', size: 10 };
    return { app, deps, file, changeSession: () => { session = 'two'; } };
}

describe('attachment destination across asynchronous preparation', () => {
    it('keeps the target selected before the confirmation dialog', async () => {
        const h = fixture(); let confirm;
        h.deps.confirmAttachment.mockImplementation(() => new Promise(resolve => { confirm = resolve; }));
        const sending = h.app.confirmAndSend(h.file);
        h.app.setView({ type: 'local_room', id: 'second' }); confirm({ ok: true }); await sending;
        expect(h.deps._sendNativeRoomAttachment).not.toHaveBeenCalled();
    });
    it('cancels when photo preparation finishes in a different room', async () => {
        let prepared;
        const h = fixture({ _preparePhoto: vi.fn(() => new Promise(resolve => { prepared = resolve; })) });
        const sending = h.app.sendAttachmentFile(h.file);
        await vi.waitFor(() => expect(prepared).toBeTypeOf('function'));
        h.app.setView({ type: 'local_room', id: 'second' }); prepared(h.file); await sending;
        expect(h.deps._sendNativeRoomAttachment).not.toHaveBeenCalled();
        expect(h.deps.showToast).toHaveBeenCalledWith('media.conversationChanged', 'error');
    });
    it('offers a native room file device to device and never sends its bytes to the gateway', async () => {
        const h = fixture();
        h.app.setView({ type: 'local_room', id: 'native' });
        await h.app.sendAttachmentFile(h.file);
        expect(h.deps._sendNativeRoomAttachment).toHaveBeenCalledWith(h.file, expect.objectContaining({ name: 'photo.png', mime: 'image/png' }),
            expect.objectContaining({ view: expect.objectContaining({ id: 'native' }) }));
    });
    it('routes native DM files device to device', async () => {
        const h = fixture({ _nativeDirectTarget: () => true });
        h.app.setView({ type: 'local_dm', id: 'peer', peerWebid: 'did:key:peer' });
        await h.app.sendAttachmentFile(h.file);
        expect(h.deps._sendNativeDirectAttachment).toHaveBeenCalledWith(h.file, expect.objectContaining({ name: 'photo.png', mime: 'image/png' }),
            expect.objectContaining({ view: expect.objectContaining({ id: 'peer' }) }));
        expect(h.deps._sendNativeRoomAttachment).not.toHaveBeenCalled();
    });
});
