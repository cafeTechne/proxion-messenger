import { describe, it, expect, vi } from 'vitest';
import {
    buildIceServers, candidateType, classifyConnectivity, probeIceCandidates,
    DEFAULT_STUN, DEFAULT_TURN,
} from './connectivity.js';

// Most cases isolate the STUN/user-relay logic by disabling the free default relay.
const NO_DEFAULT = { includeDefaultRelay: false };

describe('buildIceServers', () => {
    it('defaults to the reputable STUN set (with the default relay disabled)', () => {
        const s = buildIceServers({ ...NO_DEFAULT });
        expect(s.map((x) => x.urls)).toEqual(DEFAULT_STUN);
    });

    it('includes the free default relay by default, and omits it when disabled', () => {
        const withRelay = buildIceServers();
        for (const d of DEFAULT_TURN) {
            expect(withRelay).toContainEqual({ ...d });
        }
        const without = buildIceServers({ includeDefaultRelay: false });
        expect(without.some((x) => /^turns?:/.test(Array.isArray(x.urls) ? x.urls[0] : x.urls))).toBe(false);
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

    it('a user relay is added ALONGSIDE the default relay (both offered)', () => {
        const s = buildIceServers({ stun: [], turn: { url: 'turns:mine:5349', username: 'u', password: 'p' } });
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
