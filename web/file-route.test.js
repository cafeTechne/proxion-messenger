import { describe, expect, it } from 'vitest';
import { FILE_ROUTES, loadFileRoute, saveFileRoute, fileTransferIce, TRANSFER_RETENTION, loadTransferRetention, saveTransferRetention } from './file-route.js';
import { buildDirectFileIceConfig } from './connectivity.js';

const memory = () => { const data = new Map(); return { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k) }; };
const relay = { url: 'turns:relay.example.net:5349', username: 'u', password: 'p' };

describe('file transfer route', () => {
    it('stores the choice and defaults to direct', () => {
        const storage = memory();
        expect(loadFileRoute(storage)).toBe('direct');
        saveFileRoute('relay', storage); expect(loadFileRoute(storage)).toBe('relay');
        saveFileRoute('direct', storage); expect(loadFileRoute(storage)).toBe('direct');
        expect(() => saveFileRoute('public', storage)).toThrow();
        expect(FILE_ROUTES).toEqual(['direct', 'fallback', 'relay']);
    });

    it('direct uses no relay and the existing direct-only policy', () => {
        const ice = fileTransferIce('direct', relay);
        expect(ice).toMatchObject({ allowRelay: false, relayMissing: false });
        const config = buildDirectFileIceConfig(ice.rtcConfiguration, { allowRelay: ice.allowRelay });
        expect(config.iceServers.flatMap(s => s.urls).some(u => /^turns?:/.test(u))).toBe(false);
    });

    it('relay-only uses only the user relay, contacts no STUN server, and never the public call relay', () => {
        const ice = fileTransferIce('relay', relay);
        expect(ice.allowRelay).toBe(true);
        expect(ice.rtcConfiguration.iceTransportPolicy).toBe('relay');
        const urls = buildDirectFileIceConfig(ice.rtcConfiguration, { allowRelay: true }).iceServers.flatMap(s => s.urls);
        expect(urls).toEqual(['turns:relay.example.net:5349']);
        expect(urls.some(u => u.includes('openrelay') || u.startsWith('stun:'))).toBe(false);
    });

    it('relay-only without a saved relay refuses to connect instead of going direct', () => {
        const ice = fileTransferIce('relay', null);
        expect(ice.relayMissing).toBe(true);
        expect(() => buildDirectFileIceConfig(ice.rtcConfiguration, { allowRelay: ice.allowRelay })).toThrow('File relay unavailable');
    });

    it('fallback adds the user relay after direct paths, or stays direct when none is saved', () => {
        const ice = fileTransferIce('fallback', relay);
        expect(ice.allowRelay).toBe(true);
        expect(ice.rtcConfiguration.iceTransportPolicy).toBeUndefined();
        const urls = buildDirectFileIceConfig(ice.rtcConfiguration, { allowRelay: true }).iceServers.flatMap(s => s.urls);
        expect(urls.at(-1)).toBe('turns:relay.example.net:5349');
        expect(fileTransferIce('fallback', null)).toMatchObject({ allowRelay: false, relayMissing: true });
    });
});

describe('transfer metadata retention', () => {
    const store = () => { const map = new Map(); return { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: k => map.delete(k), map }; };
    it('defaults to one day and stores only the other choices', () => {
        const storage = store();
        expect(loadTransferRetention(storage)).toBe('day');
        saveTransferRetention('hour', storage); expect(loadTransferRetention(storage)).toBe('hour');
        saveTransferRetention('day', storage); expect(storage.map.size).toBe(0);
        storage.setItem('proxion_transfer_retention', 'forever'); expect(loadTransferRetention(storage)).toBe('day');
        expect(() => saveTransferRetention('forever', storage)).toThrow();
        expect(TRANSFER_RETENTION).toEqual({ hour: 3600000, day: 86400000, week: 604800000 });
    });
});
