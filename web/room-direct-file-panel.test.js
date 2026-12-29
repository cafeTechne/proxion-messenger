import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoomDirectFilePanel, roomDirectStatusText } from './room-direct-file-panel.js';
import { requestStreamStoragePersistence } from './direct-file-stream.js';
import { encodeRoomDirectFileControl } from './room-direct-file.js';
import { directFileManifest } from './direct-file-protocol.js';
import { createRendering, replySnippet } from './rendering.js';
import { previewText } from './dmtext.js';
import { snapshotFromMessage } from './saved.js';
import { alice, bob, now, uuid } from './scripts/direct-file-fixtures.mjs';

vi.mock('./i18n.js', () => ({
    t: (key, values) => key + (values ? JSON.stringify(values) : ''),
    tn: (key, count) => `${key}:${count}`,
    getLocale: () => 'en',
}));

afterEach(() => vi.unstubAllGlobals());

function makeOffer() {
    const file = directFileManifest({
        name: 'architecture.pdf',
        mime: 'application/pdf',
        size: 16384,
        digest: 'b'.repeat(64),
        kind: 'file',
        spoiler: false,
    });
    return {
        v: 1,
        kind: 'room-offer',
        roomId: 'room-design',
        transferId: uuid('f1'),
        eventId: uuid('f2'),
        createdAt: now,
        expiresAt: now + 3600000,
        from: alice,
        mode: 'inline',
        file,
    };
}

function makePanelDoc() {
    const nodes = {};
    const doc = {
        activeElement: null,
        getElementById: id => nodes[id] || null,
        createElement: () => makeNode(),
    };
    function makeNode() {
        const attrs = {};
        const listeners = {};
        return {
            children: [],
            dataset: {},
            hidden: false,
            disabled: false,
            textContent: '',
            parent: null,
            append(...children) { children.forEach(c => { c.parent = this; this.children.push(c); }); },
            replaceChildren() { this.children.forEach(c => { c.parent = null; }); this.children = []; },
            remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); },
            setAttribute(k, v) { attrs[k] = v; },
            getAttribute: k => attrs[k],
            removeAttribute(k) { delete attrs[k]; },
            focus() { doc.activeElement = this; },
            addEventListener(k, fn) { listeners[k] = fn; },
            removeEventListener(k) { delete listeners[k]; },
            dispatchClick(target) { return listeners.click?.({ target }); },
            closest(selector) {
                if (selector === '[data-room-direct-action]' && this.dataset.roomDirectAction) return this;
                if (selector === '[data-room-direct-transfer]' && this.dataset.roomDirectTransfer) return this;
                return this.parent?.closest?.(selector) || null;
            },
        };
    }
    nodes['room-direct-file-transfers'] = makeNode();
    return { doc, root: nodes['room-direct-file-transfers'] };
}

describe('room-direct-file-panel and rendering presentation', () => {
    it('renders sender per-device count, live Direct route, and Stop serving without claiming whole-room delivery', async () => {
        const { doc, root } = makePanelDoc();
        const offer = makeOffer();
        let items = [{
            offer,
            role: 'sender',
            phase: 'transferring',
            bytes: 8192,
            route: 'direct',
            liveSession: true,
            sourceAvailable: true,
            deliveredCount: 1,
            activeUploads: 1,
            revoked: false,
        }];
        const cancelOffer = vi.fn(() => {
            items = [{ ...items[0], phase: 'cancelled', revoked: true, liveSession: false }];
        });
        const panel = createRoomDirectFilePanel({
            service: { list: () => items, cancelOffer },
            getRoomId: () => 'room-design',
            doc,
        });
        panel.changed();

        expect(root.hidden).toBe(false);
        const row = root.children[0];
        const statusEl = row.children[2];
        expect(statusEl.textContent).toContain('directFiles.roomDeliveredCount{"count":1}');
        expect(statusEl.textContent).toContain('directFiles.routeDirect');
        expect(statusEl.textContent).not.toBe('directFiles.delivered');

        const stopBtn = row.children[3].children.find(b => b.dataset.roomDirectAction === 'stop-serving');
        expect(stopBtn.hidden).toBe(false);
        await root.dispatchClick(stopBtn);
        await new Promise(r => setTimeout(r, 0));
        expect(cancelOffer).toHaveBeenCalledWith(offer.transferId);
        expect(statusEl.textContent).toContain('directFiles.roomStoppedServing');
        panel.destroy();
    });

    it('saves a completed stream, resumes stored progress and cancels only that transfer', async () => {
        const { doc, root } = makePanelDoc();
        const offer = { ...makeOffer(), mode: 'stream' };
        const other = { ...offer, transferId: uuid('f3'), eventId: uuid('f4') };
        const items = [
            { offer, role: 'recipient', phase: 'saved', bytes: 16384, savedOnDevice: true, route: 'unknown', liveSession: false, revoked: false },
            { offer: other, role: 'recipient', phase: 'interrupted', bytes: 4096, savedOnDevice: false, route: 'unknown', liveSession: false, revoked: false },
        ];
        const file = new Blob(['saved bytes']);
        const service = { list: () => items, readReceived: vi.fn(async () => file), cancelDownload: vi.fn(async () => ({ ok: true })), revokeMember: vi.fn(), removeReceived: vi.fn(async () => ({ ok: true })) };
        const clicks = [];
        const create = doc.createElement;
        doc.createElement = () => Object.assign(create(), { click() { clicks.push(this.download); } });
        doc.body = { append() {} };
        vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:saved'), revokeObjectURL: vi.fn() });
        let allowRemove = false;
        const confirmRemove = vi.fn(async () => allowRemove);
        const panel = createRoomDirectFilePanel({ service, getRoomId: () => 'room-design', doc, confirmRemove });
        panel.changed();
        const button = (row, action) => row.children[3].children.find(b => b.dataset.roomDirectAction === action);
        const [saved, partial] = root.children;
        expect(button(saved, 'save').hidden).toBe(false);
        expect(button(saved, 'download').hidden).toBe(true);
        expect(button(saved, 'cancel').hidden).toBe(true);
        expect(button(partial, 'save').hidden).toBe(true);
        expect(button(partial, 'retry').textContent).toBe('directFiles.resume');
        expect(button(partial, 'cancel').hidden).toBe(false);

        await root.dispatchClick(button(saved, 'save'));
        expect(service.readReceived).toHaveBeenCalledWith(offer.transferId, { lazy: true });
        expect(clicks).toEqual(['architecture.pdf']);

        expect(button(saved, 'remove').hidden).toBe(false);
        expect(button(partial, 'remove').hidden).toBe(true);
        await root.dispatchClick(button(saved, 'remove'));
        expect(confirmRemove).toHaveBeenCalledTimes(1);
        expect(service.removeReceived).not.toHaveBeenCalled();
        allowRemove = true;
        await root.dispatchClick(button(saved, 'remove'));
        expect(service.removeReceived).toHaveBeenCalledWith(offer.transferId);

        await root.dispatchClick(button(partial, 'cancel'));
        expect(service.cancelDownload).toHaveBeenCalledWith(other.transferId);
        expect(service.revokeMember).not.toHaveBeenCalled();

        service.readReceived.mockResolvedValueOnce(null);
        const onError = vi.fn();
        panel.destroy();
        const again = createRoomDirectFilePanel({ service, getRoomId: () => 'room-design', doc, onError });
        again.changed();
        await root.dispatchClick(button(root.children[0], 'save'));
        expect(onError).toHaveBeenCalledWith('source_missing');
        again.destroy();
    });

    it('offers Locate original file to a sender whose source is missing', async () => {
        const { doc, root } = makePanelDoc();
        const offer = { ...makeOffer(), mode: 'stream' };
        let items = [{ offer, role: 'sender', phase: 'source-missing', bytes: 0, route: 'unknown', liveSession: false, sourceAvailable: false, deliveredCount: 0, activeUploads: 0, revoked: false }];
        const picked = new Blob(['original']);
        const service = { list: () => items, reattachSource: vi.fn(async () => { items = [{ ...items[0], phase: 'serving', sourceAvailable: true }]; return { ok: true }; }) };
        const opened = [];
        const create = doc.createElement;
        doc.createElement = () => Object.assign(create(), { click() { opened.push(this.type); } });
        const onError = vi.fn();
        const panel = createRoomDirectFilePanel({ service, getRoomId: () => 'room-design', doc, onError });
        panel.changed();
        const row = root.children[0];
        const reselect = row.children[3].children.find(b => b.dataset.roomDirectAction === 'reselect');
        expect(reselect.hidden).toBe(false);
        expect(reselect.textContent).toBe('directFiles.reselect');
        await root.dispatchClick(reselect);
        expect(opened).toEqual(['file']);
        const input = row.children[4];
        input.files = [picked];
        await input.onchange();
        expect(service.reattachSource).toHaveBeenCalledWith(offer.transferId, picked);
        expect(onError).not.toHaveBeenCalled();
        await new Promise(r => setTimeout(r, 0));
        expect(reselect.hidden).toBe(true);
        service.reattachSource.mockResolvedValueOnce({ ok: false, reason: 'source_changed' });
        items = [{ ...items[0], phase: 'source-missing', sourceAvailable: false }];
        panel.refresh(); await new Promise(r => setTimeout(r, 0));
        input.files = [picked];
        await input.onchange();
        expect(onError).toHaveBeenCalledWith('source_changed');
        panel.destroy();
    });

    it('renders [proxion-room-direct-file:v1] Long Chat messages as attachment cards and clean snippets', () => {
        const offer = makeOffer();
        const encoded = encodeRoomDirectFileControl(offer, { now });
        const msg = {
            message_id: 'm-room-1',
            thread_id: 'room-design',
            from_webid: alice.webId,
            from_display_name: 'Alice',
            content: encoded,
            timestamp: new Date(now).toISOString(),
            sender_verified: true,
        };

        // Snippets, transcript previews, and saved message snapshots show filename, never raw JSON
        expect(replySnippet(msg)).toBe('architecture.pdf');
        expect(previewText(msg, 'Notice', false)).toBe('architecture.pdf');
        expect(snapshotFromMessage(msg, { id: 'room-design', type: 'local_room', name: 'Design' }).content).toBe('architecture.pdf');

        // Message feed renders an attachment card with Download button for recipient
        const els = {};
        function mkEl() {
            return {
                _children: [],
                className: '', id: '', innerHTML: '', textContent: '', title: '', value: '',
                scrollTop: 0, scrollHeight: 1000, clientHeight: 500,
                style: {}, dataset: {},
                classList: { _s: new Set(), add(c) { this._s.add(c); }, contains(c) { return this._s.has(c); } },
                setAttribute() {}, addEventListener() {},
                appendChild(c) { this._children.push(c); if (c.id) els[c.id] = c; return c; },
                insertBefore(c) { this._children.unshift(c); return c; },
                querySelectorAll() { return []; },
                querySelector() { return null; },
                get firstElementChild() { return this._children[0] || null; },
                nextElementSibling: null, nextSibling: null,
            };
        }
        const feed = mkEl();
        els['message-feed'] = feed;
        els['jump-to-present'] = mkEl();
        vi.stubGlobal('WebSocket', { OPEN: 1 });
        vi.stubGlobal('document', { getElementById: id => els[id] || null, createElement: () => mkEl() });
        vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });

        const messageMap = {};
        const allMessages = [];
        const rendering = createRendering({
            getActiveView: () => ({ id: 'room-design', type: 'local_room', pod: true }),
            isPodRoom: () => true,
            getSocket: () => ({ readyState: 1, send: () => {} }),
            getSelfWebId: () => bob.webId,
            getSelfPubHex: () => '',
            getSelfDid: () => bob.deviceId,
            resolvePeerName: () => 'Alice',
            getCurrentDisappearMs: () => 0,
            getMessageMap: () => messageMap,
            getAllMessages: () => allMessages,
            getUserPresence: () => ({}),
            renderReactions: () => {},
            openCtxMenu: () => {},
            sendUpdateLastRead: () => {},
        });
        rendering.renderMessage(msg);
        const msgNode = els[`msg-${msg.message_id}`];
        expect(msgNode).toBeDefined();
        const bodyHtml = msgNode._children.map(c => c.innerHTML).join('\n');
        expect(bodyHtml).toContain(`data-room-direct-card="${offer.transferId}"`);
        expect(bodyHtml).toContain(`data-room-direct-offer="${offer.transferId}"`);
        expect(bodyHtml).toContain('architecture.pdf');
        expect(bodyHtml).not.toContain('[proxion-room-direct-file:v1]');
    });
});

describe('room large-file storage warning', () => {
    it('warns on saved large files only when the browser refused persistent storage', async () => {
        const item = { offer: { mode: 'stream', file: { size: 10 } }, role: 'recipient', phase: 'saved', bytes: 10 };
        await requestStreamStoragePersistence({ storage: { persisted: async () => false, persist: async () => true }, reset: true });
        expect(roomDirectStatusText(item)).not.toContain('directFiles.storageMayBeCleared');
        await requestStreamStoragePersistence({ storage: { persisted: async () => false, persist: async () => false }, reset: true });
        expect(roomDirectStatusText(item)).toContain('directFiles.storageMayBeCleared');
        expect(roomDirectStatusText({ ...item, offer: { mode: 'inline', file: { size: 10 } } })).not.toContain('directFiles.storageMayBeCleared');
        expect(roomDirectStatusText({ ...item, phase: 'transferring' })).not.toContain('directFiles.storageMayBeCleared');
        await requestStreamStoragePersistence({ storage: {}, reset: true });
    });
});

describe('room copy sharing actions', () => {
    it('offers Share my copy on saved rows and Ask other members on stuck downloads', async () => {
        const { doc, root } = makePanelDoc();
        const offer = { ...makeOffer(), mode: 'stream' };
        const stuck = { ...offer, transferId: uuid('f5'), eventId: uuid('f6') };
        const items = [
            { offer, role: 'recipient', phase: 'saved', bytes: 1, savedOnDevice: true, route: 'unknown', liveSession: false, revoked: false, sharing: false },
            { offer: stuck, role: 'recipient', phase: 'requesting', bytes: 0, savedOnDevice: false, route: 'unknown', liveSession: true, revoked: false },
        ];
        const service = { list: () => items, findSources: vi.fn(async () => ({ ok: true, asked: 2 })), stopSharing: vi.fn(async () => ({ ok: true })) };
        const onShare = vi.fn(async () => ({ ok: true })), onForward = vi.fn();
        const panel = createRoomDirectFilePanel({ service, getRoomId: () => 'room-design', doc, onShare, onForward });
        panel.changed();
        const button = (row, action) => row.children[3].children.find(b => b.dataset.roomDirectAction === action);
        const [saved, waiting] = root.children;
        expect(button(saved, 'share').hidden).toBe(false);
        expect(button(saved, 'stop-sharing').hidden).toBe(true);
        expect(button(waiting, 'find-source').hidden).toBe(false);
        expect(button(saved, 'forward').hidden).toBe(false);
        expect(button(waiting, 'forward').hidden).toBe(true);
        await root.dispatchClick(button(saved, 'forward'));
        expect(onForward).toHaveBeenCalledWith(offer.transferId);
        await root.dispatchClick(button(saved, 'share'));
        expect(onShare).toHaveBeenCalledWith(items[0]);
        await root.dispatchClick(button(waiting, 'find-source'));
        expect(service.findSources).toHaveBeenCalledWith(stuck.transferId);
        items[0] = { ...items[0], sharing: true };
        items[1] = { ...items[1], findingSource: true };
        panel.refresh(); await Promise.resolve();
        expect(button(saved, 'share').hidden).toBe(true);
        expect(button(saved, 'stop-sharing').hidden).toBe(false);
        expect(button(waiting, 'find-source').hidden).toBe(true);
        expect(saved.children[2].textContent).toContain('directFiles.roomSharingCopy');
        await root.dispatchClick(button(saved, 'stop-sharing'));
        expect(service.stopSharing).toHaveBeenCalledWith(offer.transferId);
        panel.destroy();
    });
});
