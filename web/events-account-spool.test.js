import { describe, expect, it, vi } from 'vitest';
import { createAccountEvents } from './events-account.js';

// Every dependency the registered branch touches, as a no-op.
function stubMain(overrides = {}) {
    const noop = () => {};
    const anything = new Proxy(function () { return anything; }, {
        get: (_t, k) => (k === 'then' ? undefined : anything),
        apply: () => anything,
    });
    const base = new Proxy({}, { get: (t, k) => (k in t ? t[k] : anything), set: (t, k, v) => { t[k] = v; return true; } });
    Object.assign(base, { socket: null, activeView: null, _spoolTamperedShown: undefined, t: (key, p) => `${key}:${p?.count}`, showToast: noop, ...overrides });
    return base;
}

vi.stubGlobal('document', { getElementById: () => null });

describe('registered: the locked-delivery key was swapped', () => {
    it('warns the owner once per page, with the count', () => {
        vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
        const toasts = [];
        const main = stubMain({ showToast: (msg, kind) => toasts.push([msg, kind]) });
        const handle = createAccountEvents(main);
        handle({ type: 'registered', webid: 'did:key:zMe', owner: true, spool_tampered: 3 });
        handle({ type: 'registered', webid: 'did:key:zMe', owner: true, spool_tampered: 3 });
        expect(toasts).toEqual([['security.spoolTampered:3', 'warning']]);
    });

    it('says nothing to a guest account or without the field', () => {
        vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
        const toasts = [];
        const main = stubMain({ showToast: (msg) => toasts.push(msg) });
        const handle = createAccountEvents(main);
        handle({ type: 'registered', webid: 'did:key:zGuest', owner: false, spool_tampered: 2 });
        handle({ type: 'registered', webid: 'did:key:zMe', owner: true });
        expect(toasts).toEqual([]);
    });
});

describe('pod_auth_error: actionable error toast', () => {
    it('shows a sticky error toast with a Settings action that opens pod settings', () => {
        const calls = [];
        const openSettingsToPod = vi.fn();
        const main = stubMain({
            t: (key) => key,
            openSettingsToPod,
            showToast: (msg, kind, opts) => calls.push({ msg, kind, opts }),
        });
        const handle = createAccountEvents(main);
        handle({ type: 'pod_auth_error', message: '401' });
        expect(calls).toHaveLength(1);
        expect(calls[0].msg).toBe('toast.podAuthExpired');
        expect(calls[0].kind).toBe('error');
        expect(calls[0].opts?.action?.label).toBe('control.settings');
        calls[0].opts.action.onClick();
        expect(openSettingsToPod).toHaveBeenCalledOnce();
    });
});

describe('registered: discovery does not clear room list early', () => {
    it('leaves #room-list intact when sending get_rooms', () => {
        vi.useFakeTimers();
        const prevWebSocket = globalThis.WebSocket;
        const prevDocument = globalThis.document;
        const roomList = { innerHTML: '<li id="nav-r1">notification-one</li>' };
        const sent = [];
        try {
            vi.stubGlobal('WebSocket', { OPEN: 1 });
            vi.stubGlobal('document', { getElementById: (id) => (id === 'room-list' ? roomList : null) });
            vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
            const socket = { readyState: 1, send: (raw) => sent.push(JSON.parse(raw)) };
            const main = stubMain({ socket, crossMode: null, desktopNotifEnabled: false });
            const handle = createAccountEvents(main);
            handle({ type: 'registered', webid: 'did:key:zMe' });
            vi.advanceTimersByTime(150);
            expect(sent.some((cmd) => cmd.cmd === 'get_rooms')).toBe(true);
            expect(roomList.innerHTML).toBe('<li id="nav-r1">notification-one</li>');
        } finally {
            vi.useRealTimers();
            vi.stubGlobal('WebSocket', prevWebSocket);
            vi.stubGlobal('document', prevDocument);
        }
    });
});
