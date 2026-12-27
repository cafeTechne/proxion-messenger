// push.test.js — closed-app push reachability status (R78 L1). Pure helpers.
import { describe, it, expect, vi } from 'vitest';
import { isPrivateHost, closedAppPushStatus, pushStatusKey, notificationPromptGate, createPush } from './push.js';

describe('isPrivateHost', () => {
    it('distinguishes DNS names from IPv6 prefixes and covers the link-local range', () => {
        for (const h of ['fc.example.com', 'fd.example.com', 'fe80.example.com', 'fca.example.com']) expect(isPrivateHost(h)).toBe(false);
        for (const h of ['[fe90::1]', 'fea0::1', 'febf::123', '[fc00::1]', 'localhost.', 'printer.local.']) expect(isPrivateHost(h)).toBe(true);
        expect(isPrivateHost('[2001:4860:4860::8888]')).toBe(false);
        expect(isPrivateHost('not/a/host')).toBe(true);
    });
    it('treats loopback, private, and mDNS hosts as unreachable', () => {
        for (const h of ['localhost', 'x.local', '127.0.0.1', '::1', '[::1]',
            '10.0.0.5', '192.168.1.20', '172.16.4.1', '172.31.255.1', '169.254.1.1', '0.0.0.0']) {
            expect(isPrivateHost(h)).toBe(true);
        }
    });
    it('treats public hostnames and IPs as reachable', () => {
        for (const h of ['proxion.example', 'pod.alice.net', '8.8.8.8', '172.32.0.1', '192.167.0.1']) {
            expect(isPrivateHost(h)).toBe(false);
        }
    });
});

describe('closedAppPushStatus', () => {
    it('is off without notification permission', () => {
        expect(closedAppPushStatus({ origin: 'https://proxion.example', permission: 'default' })).toBe('off');
        expect(closedAppPushStatus({ origin: 'https://proxion.example', permission: 'denied' })).toBe('off');
    });
    it('is in-app-only when granted but served from a private origin', () => {
        expect(closedAppPushStatus({ origin: 'http://localhost:8080', permission: 'granted' })).toBe('in-app-only');
        expect(closedAppPushStatus({ origin: 'http://192.168.1.10:8080', permission: 'granted' })).toBe('in-app-only');
    });
    it('is on when granted and served from a public origin', () => {
        expect(closedAppPushStatus({ origin: 'https://proxion.example', permission: 'granted' })).toBe('on');
    });
    it('is off when the user turned desktop notifications off even with granted permission', () => {
        expect(closedAppPushStatus({ origin: 'https://proxion.example', permission: 'granted', enabled: false })).toBe('off');
    });
    it('is off when the origin is unparseable', () => {
        expect(closedAppPushStatus({ origin: 'not a url', permission: 'granted' })).toBe('off');
    });
});

describe('closedAppPushStatus with a probed channel', () => {
    const pub = 'https://proxion.example';
    it('reports pod support whatever the permission', () => {
        expect(closedAppPushStatus({ origin: pub, permission: 'default', channel: 'pod-webpush' })).toBe('pod-supported');
    });
    it('says plainly when nothing sends closed-app pushes', () => {
        expect(closedAppPushStatus({ origin: pub, permission: 'granted', channel: 'none' })).toBe('unavailable');
        expect(closedAppPushStatus({ origin: pub, permission: 'default', channel: 'none' })).toBe('unavailable');
        expect(closedAppPushStatus({ origin: 'http://localhost:8080', permission: 'granted', channel: 'none' })).toBe('in-app-only');
    });
    it('keeps the permission check for a gateway sender', () => {
        expect(closedAppPushStatus({ origin: pub, permission: 'granted', channel: 'gateway' })).toBe('on');
        expect(closedAppPushStatus({ origin: pub, permission: 'default', channel: 'gateway' })).toBe('off');
    });
    it('puts the iOS install requirement first', () => {
        expect(closedAppPushStatus({ origin: pub, permission: 'granted', channel: 'gateway', needsInstall: true })).toBe('needs-install');
    });
});

describe('pushStatusKey', () => {
    it('maps each status to its Settings line', () => {
        expect(pushStatusKey('needs-install', { web: true })).toBe('push.iosInstall');
        expect(pushStatusKey('pod-supported', { web: true })).toBe('push.podWebPush');
        expect(pushStatusKey('unavailable', { web: true })).toBe('push.podNoWebPush');
        expect(pushStatusKey('unavailable')).toBe('push.bgNoSender');
        expect(pushStatusKey('pending', { web: true })).toBe('push.foregroundOnly');
        expect(pushStatusKey('in-app-only')).toBe('push.bgInAppOnly');
        expect(pushStatusKey('on', { registered: true })).toBe('push.bgOn');
        expect(pushStatusKey('on')).toBe('push.bgPending');
        expect(pushStatusKey('off')).toBe('push.bgOff');
    });
});

describe('notificationPromptGate (iOS and user gesture)', () => {
    const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
    const win = (standalone = false, extra = {}) => ({ Notification: {}, matchMedia: (q) => ({ matches: standalone && q === '(display-mode: standalone)' }), ...extra });
    it('never offers the prompt in an iOS Safari tab', () => {
        expect(notificationPromptGate({ win: win(), nav: { userAgent: IPHONE, standalone: false } })).toBe('needs-install');
        // iOS Safari tabs have no Notification API at all.
        expect(notificationPromptGate({ win: {}, nav: { userAgent: IPHONE, standalone: false } })).toBe('needs-install');
        // iPadOS reports a Mac user agent.
        expect(notificationPromptGate({ win: win(), nav: { userAgent: 'Macintosh', platform: 'MacIntel', maxTouchPoints: 5 } })).toBe('needs-install');
    });
    it('offers it inside the installed Home Screen app', () => {
        expect(notificationPromptGate({ win: win(), nav: { userAgent: IPHONE, standalone: true } })).toBe('allowed');
        expect(notificationPromptGate({ win: win(true), nav: { userAgent: IPHONE } })).toBe('allowed');
    });
    it('needs a live user gesture where the browser reports one', () => {
        const nav = (isActive) => ({ userAgent: IPHONE, standalone: true, userActivation: { isActive } });
        expect(notificationPromptGate({ win: win(), nav: nav(false) })).toBe('needs-gesture');
        expect(notificationPromptGate({ win: win(), nav: nav(true) })).toBe('allowed');
        expect(notificationPromptGate({ win: win(), nav: { userAgent: 'Firefox', userActivation: { isActive: false } } })).toBe('needs-gesture');
    });
    it('is unsupported without the Notification API off iOS', () => {
        expect(notificationPromptGate({ win: {}, nav: { userAgent: 'Firefox' } })).toBe('unsupported');
    });
});

describe('disablePush', () => {
    it('removes the gateway subscription it was given and the browser one', async () => {
        const store = { proxion_push_sub_id: 'sub-1' };
        globalThis.localStorage = {
            getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); },
            removeItem: (k) => { delete store[k]; },
        };
        globalThis.WebSocket = { OPEN: 1 };
        const unsubscribe = vi.fn(async () => true);
        globalThis.navigator = { serviceWorker: { ready: Promise.resolve({
            pushManager: { getSubscription: async () => ({ unsubscribe }) } }) } };
        const sent = [];
        const push = createPush({ getSocket: () => ({ readyState: 1, send: (m) => sent.push(JSON.parse(m)) }) });
        await push.disablePush();
        expect(sent).toEqual([{ cmd: 'unsubscribe_push', subscription_id: 'sub-1' }]);
        expect(unsubscribe).toHaveBeenCalled();
        expect(store.proxion_push_sub_id).toBeUndefined();
        push.rememberSubscription('sub-2');
        expect(store.proxion_push_sub_id).toBe('sub-2');
    });
});
