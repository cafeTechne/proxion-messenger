import { describe, it, expect, vi } from 'vitest';
import { statusFromHeartbeat, createWebPresence } from './webpresence.js';

describe('statusFromHeartbeat', () => {
    const now = 1_000_000_000;
    it('is offline with no doc or no heartbeat', () => {
        expect(statusFromHeartbeat(null, now).status).toBe('offline');
        expect(statusFromHeartbeat({ status: 'online' }, now).status).toBe('offline');
    });
    it('keeps the doc status for a fresh heartbeat', () => {
        expect(statusFromHeartbeat({ status: 'online', heartbeat: now - 1000 }, now).status).toBe('online');
        expect(statusFromHeartbeat({ status: 'busy', heartbeat: now - 1000 }, now).status).toBe('busy');
    });
    it('decays to away then offline as the heartbeat ages', () => {
        expect(statusFromHeartbeat({ status: 'online', heartbeat: now - 60_000 }, now).status).toBe('away');
        expect(statusFromHeartbeat({ status: 'online', heartbeat: now - 999_000 }, now).status).toBe('offline');
    });
    it('honors an explicit offline doc even if fresh', () => {
        expect(statusFromHeartbeat({ status: 'offline', heartbeat: now - 100 }, now).status).toBe('offline');
    });
    it('reports lastSeen as the heartbeat time', () => {
        expect(statusFromHeartbeat({ status: 'online', heartbeat: 42 }, now).lastSeen).toBe(42);
    });
    it('prefers the server time (serverMs) over a skewed heartbeat for freshness', () => {
        // Writer clock is 10 min ahead: heartbeat looks fresh, but the server wrote
        // it 10 min ago, so it should read offline. lastSeen stays the heartbeat.
        const doc = { status: 'online', heartbeat: now + 600_000, serverMs: now - 600_000 };
        const r = statusFromHeartbeat(doc, now);
        expect(r.status).toBe('offline');
        expect(r.lastSeen).toBe(now + 600_000);
    });
    it('falls back to the heartbeat when there is no server time', () => {
        expect(statusFromHeartbeat({ status: 'online', heartbeat: now - 1000, serverMs: null }, now).status).toBe('online');
    });
});

function harness({ presence = {}, contacts = [] } = {}) {
    const events = [];
    const written = [];
    const pod = {
        podWritePresence: vi.fn(async (s) => { written.push(s); return true; }),
        podReadPresence: vi.fn(async (root) => presence[root] || null),
        presenceUrlFor: (root) => root + 'proxion/presence.json',
    };
    const notify = { watchResource: vi.fn(() => () => {}) };
    const eng = createWebPresence({
        pod, notify, handleEvent: (e) => events.push(e),
        getContacts: () => contacts,
        peerPodRoot: (webid) => webid.replace(/profile\/card#me$/, ''),
        now: () => 1000,
        heartbeatMs: 999999,
    });
    return { eng, pod, notify, events, written };
}

describe('createWebPresence', () => {
    it('subscribing a contact reads presence and emits presence_update', async () => {
        const { eng, notify, events } = harness({
            presence: { 'https://bob.example/': { status: 'online', heartbeat: 1000 } },
        });
        eng.subscribeContact('https://bob.example/profile/card#me');
        await Promise.resolve(); await Promise.resolve();
        expect(notify.watchResource).toHaveBeenCalled();
        const ev = events.find((e) => e.type === 'presence_update');
        expect(ev).toMatchObject({ webid: 'https://bob.example/profile/card#me', status: 'online' });
    });

    it('a stale heartbeat is reported away/offline', async () => {
        const { eng, events } = harness({
            presence: { 'https://old.example/': { status: 'online', heartbeat: 1000 - 60_000 } },
        });
        eng.subscribeContact('https://old.example/profile/card#me');
        await Promise.resolve(); await Promise.resolve();
        expect(events.find((e) => e.type === 'presence_update').status).toBe('away');
    });

    it('does not subscribe the same contact twice', () => {
        const { eng, notify } = harness({ presence: { 'https://x/': { status: 'online', heartbeat: 1000 } } });
        eng.subscribeContact('https://x/profile/card#me');
        eng.subscribeContact('https://x/profile/card#me');
        expect(notify.watchResource).toHaveBeenCalledTimes(1);
        expect(eng._subs.size).toBe(1);
    });

    it('start() beats online and syncs contacts', async () => {
        const { eng, written, pod } = harness({
            contacts: ['https://a/profile/card#me', 'https://b/profile/card#me'],
            presence: {},
        });
        eng.start();
        expect(written[0]).toBe('online');
        expect(pod.podReadPresence).toHaveBeenCalledTimes(2);
        eng.stop();
    });

    it('start() is idempotent: a second call does not re-beat or start a second timer', () => {
        const { eng, written } = harness();
        const setSpy = vi.spyOn(globalThis, 'setInterval');
        eng.start();
        eng.start();   // e.g. a reconnect calling start again
        expect(written).toEqual(['online']);       // only the first start's beat
        expect(setSpy).toHaveBeenCalledTimes(1);   // one heartbeat timer, not two
        eng.stop();
        setSpy.mockRestore();
    });

    it('stop() re-enables a subsequent start (not permanently disabled)', () => {
        const { eng, written } = harness();
        eng.start();
        eng.stop();
        eng.start();
        expect(written).toEqual(['online', 'online']);   // a real beat on each start
        eng.stop();
    });

    it('caps the number of live subscriptions', () => {
        const many = Array.from({ length: 5 }, (_, i) => `https://p${i}/profile/card#me`);
        const { eng } = harness({ contacts: many });
        const capped = createWebPresence({
            pod: { podWritePresence: vi.fn(), podReadPresence: vi.fn(async () => null), presenceUrlFor: (r) => r },
            notify: { watchResource: () => () => {} }, handleEvent: () => {},
            getContacts: () => many, peerPodRoot: (w) => w, maxSubs: 2,
        });
        capped.syncContacts();
        expect(capped._subs.size).toBe(2);
        eng.stop(); capped.stop();
    });
});

describe('presence teardown and subscription ownership', () => {
    const flush = async () => { for(let i=0;i<6;i++) await Promise.resolve(); };
    it('does not emit a pending presence read after stop', async () => {
        let release; const events=[];
        const engine=createWebPresence({ pod:{ podReadPresence:()=>new Promise(r=>{release=r;}),presenceUrlFor:r=>r },
            handleEvent:e=>events.push(e),peerPodRoot:w=>w });
        engine.subscribeContact('https://peer/'); engine.stop(); release({heartbeat:1,status:'online'}); await flush();
        expect(events).toEqual([]);
    });
    it('removes subscriptions for contacts no longer present', async () => {
        let contacts=['https://one/']; const unsub=vi.fn();
        const engine=createWebPresence({ pod:{podReadPresence:async()=>null,presenceUrlFor:r=>r},notify:{watchResource:()=>unsub},
            handleEvent:()=>{},getContacts:()=>contacts,peerPodRoot:w=>w });
        engine.syncContacts(); contacts=[]; engine.syncContacts();
        expect(unsub).toHaveBeenCalledOnce(); expect(engine._subs.size).toBe(0); engine.stop();
    });
    it('keeps the newest completed refresh when reads arrive in reverse order', async () => {
        const reads=[],events=[]; let refresh;
        const engine=createWebPresence({pod:{podReadPresence:()=>new Promise(r=>reads.push(r)),presenceUrlFor:r=>r},
            notify:{watchResource:(_,fn)=>{refresh=fn;return()=>{};}},handleEvent:e=>events.push(e),peerPodRoot:w=>w,now:()=>1000});
        engine.subscribeContact('https://peer/'); refresh();
        reads[1]({heartbeat:900,status:'busy'}); await flush(); reads[0]({heartbeat:800,status:'online'}); await flush();
        expect(events.map(e=>e.status)).toEqual(['busy']); engine.stop();
    });
    it('contains a rejected heartbeat and coalesces concurrent writes', async () => {
        let release; const write=vi.fn(()=>new Promise(r=>{release=r;}));
        const engine=createWebPresence({pod:{podWritePresence:write},handleEvent:()=>{},peerPodRoot:w=>w});
        const a=engine.beat('online'),b=engine.beat('online'); expect(write).toHaveBeenCalledTimes(1);
        release(false); await Promise.all([a,b]);
        const broken=createWebPresence({pod:{podWritePresence:async()=>{throw Error('offline');}},handleEvent:()=>{},peerPodRoot:w=>w});
        await expect(broken.beat()).resolves.toBe(false);
    });
    it('a removed contact cannot publish its retained watch callback', async () => {
        let contacts=['https://peer/'],watch;const events=[];
        const engine=createWebPresence({pod:{podReadPresence:async()=>({status:'busy',heartbeat:1}),presenceUrlFor:r=>r},
            notify:{watchResource:(_,fn)=>{watch=fn;return()=>{};}},getContacts:()=>contacts,handleEvent:e=>events.push(e),peerPodRoot:w=>w});
        engine.syncContacts(); await flush(); events.length=0;contacts=[];engine.syncContacts();watch();await flush();
        expect(events).toEqual([]);engine.stop();
    });
});
it.each([NaN,Infinity,'invalid'])('malformed heartbeat %s is safely offline', heartbeat => {
    expect(statusFromHeartbeat({heartbeat,status:'online'},1000)).toEqual({status:'offline',lastSeen:0});
});
it('never forwards arbitrary presence status strings',()=>{
    expect(statusFromHeartbeat({heartbeat:999,status:'attacker-controlled'},1000).status).toBe('online');
});

it('does not publish an old account read after the account scope changes', async () => {
    let scope = 'alice', resolve;
    const handleEvent = vi.fn();
    const eng = createWebPresence({
        pod: { podReadPresence: () => new Promise(r => { resolve = r; }), presenceUrlFor: () => null },
        getScope: () => scope, handleEvent, peerPodRoot: x => x,
    });
    eng.subscribeContact('https://peer.example/');
    scope = 'bob';
    resolve({ heartbeat: Date.now(), status: 'online' });
    await Promise.resolve(); await Promise.resolve();
    expect(handleEvent).not.toHaveBeenCalled();
    eng.stop();
});

it('attempts an offline unload write even while the online heartbeat is pending', () => {
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', new EventTarget());
    const { eng, pod } = harness();
    pod.podWritePresence.mockImplementation(() => new Promise(() => {}));
    eng.start();
    try {
        window.dispatchEvent(new Event('beforeunload'));
        expect(pod.podWritePresence.mock.calls.map(x => x[0])).toEqual(['online', 'offline']);
    } finally { eng.stop(); vi.unstubAllGlobals(); }
});
