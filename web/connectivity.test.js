import { describe, it, expect, vi } from 'vitest';
import {
    buildIceServers, candidateType, classifyConnectivity, probeIceCandidates,
    buildDirectFileIceConfig, isDirectFileCandidateAllowed, isDirectFileSdpAllowed, inspectSelectedRoute,
    PUBLIC_STUN, DEFAULT_TURN, currentStun, loadPublicStun, savePublicStun, setGatewayStun, relayStunUrls,
} from './connectivity.js';

// Most cases isolate the STUN/user-relay logic by disabling the free default relay.
const NO_DEFAULT = { includeDefaultRelay: false };

describe('buildIceServers', () => {
    it('uses no third-party STUN unless the user turns public STUN on', () => {
        const store = new Map(), storage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) };
        expect(buildIceServers({ ...NO_DEFAULT })).toEqual([]);
        expect(currentStun({ storage })).toEqual([]);
        savePublicStun(true, storage);
        expect(loadPublicStun(storage)).toBe(true);
        expect(currentStun({ storage })).toEqual(PUBLIC_STUN);
        savePublicStun(false, storage);
        setGatewayStun(['stun:gw.example:3478', 'turn:not-stun.example', 7]);
        try {
            expect(currentStun({ storage, turn: { url: 'turn:relay.example:3478?transport=udp' } }))
                .toEqual(['stun:gw.example:3478', 'stun:relay.example:3478']);
            expect(relayStunUrls({ raw: [{ urls: ['turns:r.example:443', 'turn:r.example:3478'] }] })).toEqual(['stun:r.example:3478']);
        } finally { setGatewayStun([]); }
    });

    it('omits the free default relay by default, and includes it only when opted in', () => {
        const defaultOff = buildIceServers();
        expect(defaultOff.some((x) => /^turns?:/.test(Array.isArray(x.urls) ? x.urls[0] : x.urls))).toBe(false);
        const withRelay = buildIceServers({ includeDefaultRelay: true });
        for (const d of DEFAULT_TURN) {
            expect(withRelay).toContainEqual({ ...d });
        }
    });

    it('normalizes a long-term credential TURN server', () => {
        const s = buildIceServers({ stun: [], turn: { url: 'turns:relay.example:5349', username: 'u', password: 'p' }, ...NO_DEFAULT });
        expect(s).toEqual([{ urls: 'turns:relay.example:5349', username: 'u', credential: 'p' }]);
    });

    it('accepts credential as an alias for password', () => {
        const s = buildIceServers({ stun: [], turn: { url: 'turn:r:3478', username: 'u', credential: 'c' }, ...NO_DEFAULT });
        expect(s[0].credential).toBe('c');
    });

    it('accepts a pasted provider config (raw RTCIceServer[]), keeping turn/stun entries', () => {
        const raw = [
            { urls: 'stun:s.example:3478' },
            { urls: ['turn:t.example:3478', 'turns:t.example:5349'], username: 'u', credential: 'c' },
            { urls: 'https://not-a-relay' },   // dropped
        ];
        const s = buildIceServers({ stun: [], turn: { raw }, ...NO_DEFAULT });
        expect(s).toHaveLength(2);
        expect(s[1].username).toBe('u');
    });

    it('drops a TURN url with a bad scheme', () => {
        expect(buildIceServers({ stun: [], turn: { url: 'http://relay', username: 'u', password: 'p' }, ...NO_DEFAULT })).toEqual([]);
    });

    it('drops non-stun entries from the stun list', () => {
        expect(buildIceServers({ stun: ['stun:ok:3478', 'ftp:bad'], ...NO_DEFAULT })).toEqual([{ urls: 'stun:ok:3478' }]);
    });

    it('a user relay is added ALONGSIDE the default relay only when opted in', () => {
        const s = buildIceServers({ stun: [], turn: { url: 'turns:mine:5349', username: 'u', password: 'p' }, includeDefaultRelay: true });
        expect(s).toContainEqual({ urls: 'turns:mine:5349', username: 'u', credential: 'p' });
        expect(s).toContainEqual({ ...DEFAULT_TURN[0] });
    });
});

describe('candidateType', () => {
    it('prefers the explicit type field', () => {
        expect(candidateType({ type: 'relay' })).toBe('relay');
    });
    it('parses the type out of the raw candidate string', () => {
        expect(candidateType({ candidate: 'candidate:1 1 udp 2130706431 1.2.3.4 5000 typ srflx raddr 0.0.0.0' })).toBe('srflx');
        expect(candidateType('candidate:9 1 udp 1 10.0.0.1 4000 typ host')).toBe('host');
    });
    it('is null for nothing recognizable', () => {
        expect(candidateType(null)).toBeNull();
        expect(candidateType({ candidate: 'garbage' })).toBeNull();
    });
});

describe('classifyConnectivity', () => {
    it('relay beats stun beats host', () => {
        expect(classifyConnectivity({ host: 3, srflx: 2, relay: 1 }).level).toBe('relay');
        expect(classifyConnectivity({ host: 3, srflx: 2 }).level).toBe('stun');
        expect(classifyConnectivity({ host: 3 }).level).toBe('host');
        expect(classifyConnectivity({}).level).toBe('none');
    });
    it('names a user-facing i18n key for each verdict', () => {
        expect(classifyConnectivity({ relay: 1 }).i18nKey).toBe('conn.test.relay');
        expect(classifyConnectivity({ srflx: 1 }).i18nKey).toBe('conn.test.stun');
        expect(classifyConnectivity({ host: 1 }).i18nKey).toBe('conn.test.host');
        expect(classifyConnectivity({}).i18nKey).toBe('conn.test.none');
    });
});

describe('probeIceCandidates', () => {
    // A fake RTCPeerConnection that emits a scripted set of candidates then a null one.
    function FakePC(candidates) {
        return class {
            constructor() { this.onicecandidate = null; }
            createDataChannel() {}
            async createOffer() { return { type: 'offer', sdp: 'o' }; }
            async setLocalDescription() {
                // Emit candidates asynchronously, then the end-of-candidates null.
                Promise.resolve().then(() => {
                    for (const c of candidates) this.onicecandidate?.({ candidate: c });
                    this.onicecandidate?.({ candidate: null });
                });
            }
            close() {}
        };
    }

    it('counts candidates by type', async () => {
        const PC = FakePC([
            { type: 'host', candidate: 'x' },
            { type: 'srflx', candidate: 'x' },
            { type: 'srflx', candidate: 'x' },
            { type: 'relay', candidate: 'x' },
        ]);
        const counts = await probeIceCandidates([], { PC, timeoutMs: 500 });
        expect(counts).toEqual({ host: 1, srflx: 2, relay: 1, prflx: 0 });
    });

    it('returns zero counts when no PC is available', async () => {
        const counts = await probeIceCandidates([], { PC: null, timeoutMs: 10 });
        expect(counts).toEqual({ host: 0, srflx: 0, relay: 0, prflx: 0 });
    });
});

it('filters every raw ICE URL without mutating saved configuration', () => {
    const urls = ['turn:relay.example:3478', 'https://invalid.example', 'stun:stun.example:3478'];
    const raw = [{ urls, username: 'u', credential: 'p' }, { urls: 'ftp://bad' }];
    const result = buildIceServers({ stun: [], includeDefaultRelay: false, turn: { raw } });
    expect(result).toEqual([{ urls: ['turn:relay.example:3478', 'stun:stun.example:3478'], username: 'u', credential: 'p' }]);
    expect(raw[0].urls).toEqual(urls); expect(result[0]).not.toBe(raw[0]);
});
it('cleans a failed probe timer and ignores candidates after completion', async () => {
    vi.useFakeTimers();
    try {
        let pc;
        class PC {
            constructor() { pc = this; }
            createDataChannel() {}
            createOffer() { return Promise.reject(Error('unavailable')); }
            close() {}
        }
        const counts = await probeIceCandidates([], { PC, timeoutMs: 5000 });
        expect(vi.getTimerCount()).toBe(0);
        pc.onicecandidate?.({ candidate: { type: 'relay', candidate: 'candidate' } });
        expect(counts.relay).toBe(0);
    } finally { vi.useRealTimers(); }
});
it('a timed out probe cannot receive late candidate changes', async () => {
    vi.useFakeTimers();
    try {
        let pc;
        class PC {
            constructor() { pc = this; }
            createOffer() { return new Promise(() => {}); }
            close() {}
        }
        const done = probeIceCandidates([], { PC, timeoutMs: 100 });
        const late = pc.onicecandidate;
        await vi.advanceTimersByTimeAsync(100); const counts = await done;
        late({ candidate: { type: 'relay', candidate: 'candidate' } });
        expect(counts.relay).toBe(0);
    } finally { vi.useRealTimers(); }
});

describe('direct-file ICE config and selected-route diagnostics', () => {
    it('defaults to STUN-only and never inherits DEFAULT_TURN call relays', () => {
        const cfg = buildDirectFileIceConfig();
        expect(cfg.iceTransportPolicy).toBe('all');
        expect(cfg.iceServers.flatMap(s => s.urls)).toEqual([]); // no third-party STUN by default
        expect(() => buildDirectFileIceConfig({ iceTransportPolicy: 'relay' })).toThrow(/permission/i);
    });
    it('strips TURN URLs when direct-only and prefers turns: while dropping expired relays when allowed', () => {
        const mixed = {
            iceServers: [
                { urls: ['turn:r.example:3478', 'turns:r.example:443', 'stun:s.example:3478'], username: 'u', credential: 'p', expiresAt: 2000 },
                { urls: ['turns:expired.example:443'], expiresAt: 500 },
            ],
        };
        const direct = buildDirectFileIceConfig(mixed, { allowRelay: false, now: 1000 });
        expect(direct.iceServers).toEqual([{ urls: ['stun:s.example:3478'], username: 'u', credential: 'p' }]);
        const relayed = buildDirectFileIceConfig(mixed, { allowRelay: true, now: 1000 });
        expect(relayed.iceServers).toHaveLength(1);
        expect(relayed.iceServers[0].urls[0]).toBe('turns:r.example:443');
        expect('expiresAt' in relayed.iceServers[0]).toBe(false);
        expect(() => buildDirectFileIceConfig({ iceTransportPolicy: 'relay', iceServers: [{ urls: ['stun:s.example:3478'] }] }, { allowRelay: true })).toThrow(/unavailable/i);
    });
    it('filters relay candidates and SDP relay lines when direct-only', () => {
        expect(isDirectFileCandidateAllowed({ candidate: 'candidate:1 1 udp 1 1.2.3.4 9 typ relay' }, { allowRelay: false })).toBe(false);
        expect(isDirectFileCandidateAllowed({ candidate: 'candidate:1 1 udp 1 1.2.3.4 9 typ srflx' }, { allowRelay: false })).toBe(true);
        expect(isDirectFileSdpAllowed('v=0\r\na=candidate:1 1 udp 1 1.2.3.4 9 typ relay\r\n', { allowRelay: false })).toBe(false);
        expect(isDirectFileSdpAllowed('v=0\r\na=candidate:1 1 udp 1 1.2.3.4 9 typ relay\r\n', { allowRelay: true })).toBe(true);
    });
    it('classifies selected candidate pair stats into direct, relayed, or unknown', () => {
        expect(inspectSelectedRoute(null)).toBe('unknown');
        expect(inspectSelectedRoute(new Map([
            ['t', { id: 't', type: 'transport', selectedCandidatePairId: 'p' }],
            ['p', { id: 'p', type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r' }],
            ['l', { id: 'l', type: 'local-candidate', candidateType: 'host' }],
            ['r', { id: 'r', type: 'remote-candidate', candidateType: 'srflx' }],
        ]))).toBe('direct');
        expect(inspectSelectedRoute([
            { id: 'p', type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'l', remoteCandidateId: 'r' },
            { id: 'l', type: 'local-candidate', candidateType: 'relay' },
            { id: 'r', type: 'remote-candidate', candidateType: 'host' },
        ])).toBe('relayed');
        expect(inspectSelectedRoute([{ id: 'p', type: 'candidate-pair', state: 'in-progress', localCandidateId: 'l', remoteCandidateId: 'r' }])).toBe('unknown');
    });
});
