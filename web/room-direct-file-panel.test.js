import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoomDirectFilePanel } from './room-direct-file-panel.js';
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
