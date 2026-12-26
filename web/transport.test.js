import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
    detectMode, createTransport, createGatewayTransport, createPodTransport,
    NotSupported, gatedControlIds, gatedRootClasses, applyTransportGating,
    supportsConversationFeature,
} from './transport.js';

// The module reads window/document/localStorage defensively. Provide/withdraw
// them per test so we can exercise each detection branch.
let store;
function setStorage() {
    store = {};
    global.localStorage = {
        getItem: (k) => (k in store ? store[k] : null),
        setItem: (k, v) => { store[k] = String(v); },
    };
}
afterEach(() => {
    delete global.window;
    delete global.document;
    delete global.localStorage;
    vi.restoreAllMocks();
});

const FEATURES = ['rooms', 'history', 'invites', 'dm', 'presence', 'calls'];

describe('detectMode', () => {
    beforeEach(setStorage);

    it('defaults to gateway with no signals', () => {
        expect(detectMode()).toBe('gateway');
    });

    it('returns gateway under Tauri even if a web signal is present', () => {
        global.window = { __TAURI__: {}, location: { search: '?mode=web' } };
        expect(detectMode()).toBe('gateway');
    });

    it('honors the ?mode=web URL param and persists it', () => {
        global.window = { location: { search: '?mode=web' } };
        expect(detectMode()).toBe('web');
        expect(store.proxion_mode).toBe('web');
    });

    it('honors a <meta name="proxion-mode"> tag', () => {
        global.window = { location: { search: '' } };
        global.document = {
            querySelector: (sel) =>
                sel === 'meta[name="proxion-mode"]'
                    ? { getAttribute: () => 'web' }
                    : null,
        };
        expect(detectMode()).toBe('web');
    });

    it('falls back to a persisted localStorage mode', () => {
        store.proxion_mode = 'web';
        expect(detectMode()).toBe('web');
    });

    it('URL param outranks localStorage', () => {
        store.proxion_mode = 'web';
        global.window = { location: { search: '?mode=gateway' } };
        expect(detectMode()).toBe('gateway');
    });
});

describe('GatewayTransport', () => {
    it('supports every feature and routes sends through the connection', () => {
        const sent = [];
        const connection = {
            socketSendOrQueue: (p) => sent.push(p),
            connect: vi.fn(), flushPending: vi.fn(), forceReconnect: vi.fn(),
        };
        const t = createGatewayTransport({ connection });
        expect(t.mode).toBe('gateway');
        for (const f of FEATURES) expect(t.supports(f)).toBe(true);
        t.send({ cmd: 'x' });
        t.sendDM({ cmd: 'sealed_dm' });
        t.sendSignal({ cmd: 'ice_candidate' });
        t.publishPresence({ cmd: 'set_presence' });
        expect(sent).toEqual([
            { cmd: 'x' }, { cmd: 'sealed_dm' }, { cmd: 'ice_candidate' }, { cmd: 'set_presence' },
        ]);
        t.connect(); t.flushPending(); t.forceReconnect();
        expect(connection.connect).toHaveBeenCalled();
        expect(connection.flushPending).toHaveBeenCalled();
        expect(connection.forceReconnect).toHaveBeenCalled();
    });

    it('requires a connection', () => {
        expect(() => createGatewayTransport({})).toThrow();
    });
});

describe('PodTransport', () => {
    it('supports the full gateway-free feature set (R102-R105)', () => {
        const t = createPodTransport();
        expect(t.mode).toBe('web');
        for (const f of FEATURES) expect(t.supports(f)).toBe(true);
    });

    it('throws NotSupported for realtime ops until later phases', () => {
        const t = createPodTransport();
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        expect(() => t.sendDM({})).toThrow(NotSupported);
        expect(() => t.publishPresence({})).toThrow(NotSupported);
        expect(() => t.sendSignal({})).toThrow(NotSupported);
        expect(() => t.onIncomingDM(() => {})).toThrow(NotSupported);
    });

    it('connect/flushPending/forceReconnect are safe no-ops', () => {
        const t = createPodTransport();
        expect(() => { t.connect(); t.flushPending(); t.forceReconnect(); }).not.toThrow();
    });
});

describe('UI gating', () => {
    it('binds browser gating to controls present in the shipped page', () => {
        const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
        const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
        expect(gatedControlIds(createPodTransport()).filter(id => !ids.has(id))).toEqual([]);
        expect(gatedControlIds(createPodTransport())).toContain('import-data-btn');
    });

    it('gates nothing in gateway mode', () => {
        const connection = { socketSendOrQueue: () => {} };
        expect(gatedControlIds(createGatewayTransport({ connection }))).toEqual([]);
        expect(gatedRootClasses(createGatewayTransport({ connection }))).toEqual([]);
    });

    it('gateway mode supports the gateway-only message controls', () => {
        const connection = { socketSendOrQueue: () => {} };
        const t = createGatewayTransport({ connection });
        for (const f of ['edit', 'reactions', 'pins', 'delete', 'settings-data', 'federation']) {
            expect(t.supports(f)).toBe(true);
        }
    });

    it('web mode does not support the gateway-only message controls', () => {
        const t = createPodTransport();
        for (const f of ['edit', 'reactions', 'pins', 'delete', 'settings-data', 'federation']) {
            expect(t.supports(f)).toBe(false);
        }
    });

    it('hides the gateway-only static controls in the web build', () => {
        // The pod transport drops edit/reaction/pin/delete commands and the
        // Settings data/federation panels hit gateway-only HTTP endpoints, so
        // their static controls are gated in the browser build.
        expect(gatedControlIds(createPodTransport())).toEqual([
            'pin-panel-btn',
            'delete-for-everyone-btn',
            'export-data-btn',
            'import-data-btn',
            'settings-federation-section',
            'settings-address-row',
            'attach-btn',
            'gif-tray-btn',
            'schedule-btn',
            'poll-btn',
            'voice-record-btn',
            'settings-sec-devices',
            'settings-sec-connection',
            'settings-backup-actions', 'settings-backup-hint', 'ob-restore-kit', 'ob-save-kit-btn',
        ]);
    });

    it('web mode does not offer attachments, voice messages or disappearing messages', () => {
        // send_file, send_voice_message and set_disappear_timer have no pod path.
        const t = createPodTransport();
        for (const f of ['files', 'voice-messages', 'disappear']) expect(t.supports(f)).toBe(false);
        const connection = { socketSendOrQueue: () => {} };
        const g = createGatewayTransport({ connection });
        for (const f of ['files', 'voice-messages', 'disappear']) expect(g.supports(f)).toBe(true);
    });

    it('web mode hides the gateway-only Settings sections and their nav entries', () => {
        const t = createPodTransport();
        expect(t.supports('sessions')).toBe(false);
        expect(t.supports('gateway-connection')).toBe(false);
        const mk = () => ({ style: {}, setAttribute() {} });
        const els = { 'settings-sec-devices': mk(), 'settings-sec-connection': mk() };
        const navs = { 'settings-sec-devices': mk(), 'settings-sec-profile': mk() };
        const doc = {
            getElementById: (id) => els[id] || null,
            querySelectorAll: (sel) => {
                const id = (sel.match(/data-settings-target="([^"]+)"/) || [])[1];
                return navs[id] ? [navs[id]] : [];
            },
            documentElement: { classList: { add() {} } },
        };
        applyTransportGating(t, doc);
        expect(els['settings-sec-devices'].style.display).toBe('none');
        expect(els['settings-sec-connection'].style.display).toBe('none');
        expect(navs['settings-sec-devices'].style.display).toBe('none');
        expect(navs['settings-sec-profile'].style.display).toBeUndefined();
    });

    it('shows the browser key backup only in the web build, and the gateway recovery kit only on the desktop', () => {
        const gateway = createGatewayTransport({ connection: { socketSendOrQueue() {} } });
        const web = createPodTransport();
        expect(web.supports('key-backup')).toBe(true);
        expect(web.supports('recovery')).toBe(false);
        expect(gateway.supports('key-backup')).toBe(false);
        expect(gateway.supports('recovery')).toBe(true);
        const doc = (section) => ({
            getElementById: (id) => (id === 'settings-key-backup' ? section : null),
            querySelectorAll: () => [],
            documentElement: { classList: { add() {} } },
        });
        const inWeb = { hidden: true }, inGateway = { hidden: true };
        applyTransportGating(web, doc(inWeb));
        applyTransportGating(gateway, doc(inGateway));
        expect(inWeb.hidden).toBe(false);
        expect(inGateway.hidden).toBe(true);
        expect(gatedControlIds(gateway)).toEqual([]);
    });

    it('marks the document root to hide the dynamic message controls in the web build', () => {
        expect(gatedRootClasses(createPodTransport())).toEqual([
            'gate-no-edit', 'gate-no-reactions', 'gate-no-pins', 'gate-no-polls', 'gate-no-delete',
        ]);
    });

    it('applyTransportGating hides the web-gated controls and marks the root', () => {
        const mk = () => ({ style: {}, setAttribute(k, v) { this[k] = v; } });
        const els = {
            'add-peer-btn': mk(), 'start-call-btn': mk(),
            'pin-panel-btn': mk(), 'delete-for-everyone-btn': mk(),
            'export-data-btn': mk(), 'import-data-btn': mk(),
            'settings-federation-section': mk(),
        };
        const classes = new Set();
        const doc = {
            getElementById: (id) => els[id] || null,
            documentElement: { classList: { add: (c) => classes.add(c) } },
        };
        const hidden = applyTransportGating(createPodTransport(), doc);
        // DM/calls stay (pod-backed); the gateway-only controls are hidden.
        expect(hidden).toEqual([
            'pin-panel-btn', 'delete-for-everyone-btn',
            'export-data-btn', 'import-data-btn', 'settings-federation-section',
        ]);
        expect(els['add-peer-btn'].style.display).toBeUndefined();
        expect(els['pin-panel-btn'].style.display).toBe('none');
        expect(els['pin-panel-btn']['aria-hidden']).toBe('true');
        expect([...classes]).toEqual([
            'gate-no-edit', 'gate-no-reactions', 'gate-no-pins', 'gate-no-polls', 'gate-no-delete',
        ]);
    });

    it('applyTransportGating is a no-op in gateway mode', () => {
        const connection = { socketSendOrQueue: () => {} };
        const classes = new Set();
        const doc = {
            getElementById: () => ({ style: {}, setAttribute() {} }),
            documentElement: { classList: { add: (c) => classes.add(c) } },
        };
        expect(applyTransportGating(createGatewayTransport({ connection }), doc)).toEqual([]);
        expect([...classes]).toEqual([]);
    });
});

describe('createTransport', () => {
    beforeEach(setStorage);

    it('builds a PodTransport when mode is web', () => {
        expect(createTransport({ mode: 'web' }).mode).toBe('web');
    });

    it('builds a GatewayTransport when mode is gateway', () => {
        const connection = { socketSendOrQueue: () => {} };
        expect(createTransport({ mode: 'gateway', connection }).mode).toBe('gateway');
    });

    it('detects the mode when none is given', () => {
        expect(createTransport({ mode: 'web' }).mode).toBe('web');
        // No mode + no signals => gateway, which needs a connection.
        const connection = { socketSendOrQueue: () => {} };
        expect(createTransport({ connection }).mode).toBe('gateway');
    });
});


describe('conversation capabilities', () => {
    const gateway = createGatewayTransport({ connection: { socketSendOrQueue() {} } });
    it('turns off what would leave an encrypted native room in plain text', () => {
        for (const feature of ['schedule']) {
            expect(supportsConversationFeature(gateway, feature)).toBe(true);
            expect(supportsConversationFeature(gateway, feature, { sealedRoom: true })).toBe(false);
        }
        for (const feature of ['edit', 'reactions', 'pins', 'polls', 'files', 'voice-messages']) {
            expect(supportsConversationFeature(gateway, feature, { sealedRoom: true })).toBe(true);
        }
    });
    it('keeps scheduling and poll voting in ordinary gateway rooms', () => {
        for (const feature of ['schedule', 'polls', 'reactions']) {
            expect(supportsConversationFeature(gateway, feature)).toBe(true);
        }
    });
    it('withholds commands without a pod protocol from browser and desktop pod conversations', () => {
        for (const feature of ['schedule']) {
            expect(supportsConversationFeature(createPodTransport(), feature)).toBe(false);
            expect(supportsConversationFeature(gateway, feature, { podRoom: true })).toBe(false);
            expect(supportsConversationFeature(gateway, feature, { crossMode: true })).toBe(false);
        }
        expect(gatedControlIds(createPodTransport())).toContain('schedule-btn');
        expect(gatedControlIds(createPodTransport())).toContain('poll-btn');
    });
    it('supports edits and deletion in both pod room builds, while leaving pod DMs gated', () => {
        for (const transport of [gateway, createPodTransport()]) for (const feature of ['edit', 'delete', 'reactions', 'pins', 'polls']) {
            expect(supportsConversationFeature(transport, feature, { podRoom: true })).toBe(true);
            expect(supportsConversationFeature(transport, feature, { crossMode: true })).toBe(false);
        }
    });
    it('supports files and voice messages in both pod rooms and pod DMs', () => {
        for (const transport of [gateway, createPodTransport()]) for (const feature of ['files', 'voice-messages']) {
            expect(supportsConversationFeature(transport, feature, { podRoom: true })).toBe(true);
            expect(supportsConversationFeature(transport, feature, { crossMode: true })).toBe(true);
        }
    });
    it('retains supported history and messages when gateway commands are restricted', () => {
        for (const feature of ['history', 'rooms', 'dm']) {
            expect(supportsConversationFeature(gateway, feature, { podRoom: true })).toBe(true);
            expect(supportsConversationFeature(createPodTransport(), feature)).toBe(true);
        }
        expect(supportsConversationFeature(null, 'polls')).toBe(false);
    });
});
