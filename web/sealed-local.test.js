// Sealed localStorage: plain originals are taken over at the first unlock and
// removed, names and values on disk are sealed, only class (a) names stay plain,
// writes made while locked are sealed at the next unlock.
import { describe, it, expect } from 'vitest';
import { createRecordSealer } from './applock-vault.js';
import { createSealedLocalStorage, isPlainKey, isSealedName, PLAIN_KEYS, SEALED_LOCAL_PREFIX } from './sealed-local.js';

function memoryStorage(map = new Map()) {
    return {
        map,
        get length() { return map.size; },
        key: i => [...map.keys()][i] ?? null,
        getItem: k => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => { map.set(k, String(v)); },
        removeItem: k => { map.delete(k); },
        clear: () => map.clear(),
    };
}
const rawDump = store => JSON.stringify([...store.map.entries()]);
const key = new Uint8Array(32).fill(7);

describe('sealed localStorage', () => {
    it('passes straight through until activated', () => {
        const disk = memoryStorage();
        const s = createSealedLocalStorage({ backing: () => disk, win: null });
        s.setItem('proxion_display_name', 'Alice');
        expect(disk.getItem('proxion_display_name')).toBe('Alice');
        expect(s.getItem('proxion_display_name')).toBe('Alice');
        expect(s.length).toBe(1);
    });

    it('takes over plain originals at the first unlock and leaves only class (a) plain', async () => {
        const disk = memoryStorage();
        disk.setItem('proxion_display_name', 'Marker Alice');
        disk.setItem('proxion_e2e_peer_pub_did:key:zPeerMarker::https://me.example/#me', 'pubkey');
        disk.setItem('proxion_e2e_verified_did:key:zPeerMarker::https://me.example/#me', 'VerifiedMarker');
        disk.setItem('dmHistoryEnabled', 'true');
        disk.setItem('solidClientAuthenticationUser:abc', '{"webId":"https://me.example/#me"}');
        disk.setItem('proxion_theme', 'dark');
        disk.setItem('proxion_applock_vault', '{}');
        disk.setItem('proxion_room_e2e_s:tag', 'pxl1.x');
        const s = createSealedLocalStorage({ backing: () => disk, win: null });
        s.activate();
        expect(s.getItem('proxion_display_name')).toBe(null);   // locked: nothing open yet
        expect(s.getItem('proxion_theme')).toBe('dark');        // class (a) reads at once
        await s.setSealer(await createRecordSealer(key));
        await s.flush();

        expect(s.getItem('proxion_display_name')).toBe('Marker Alice');
        expect(s.getItem('dmHistoryEnabled')).toBe('true');
        const dump = rawDump(disk);
        for (const marker of ['Marker Alice', 'zPeerMarker', 'VerifiedMarker', 'me.example', 'dmHistoryEnabled']) expect(dump).not.toContain(marker);
        const plain = [...disk.map.keys()].filter(k => !k.startsWith(SEALED_LOCAL_PREFIX)).sort();
        expect(plain).toEqual(['proxion_applock_vault', 'proxion_room_e2e_s:tag', 'proxion_theme']);
        for (const [k, v] of disk.map) if (k.startsWith(SEALED_LOCAL_PREFIX)) expect(v.startsWith('pxl1.')).toBe(true);
    });

    it('reopens after a reload, and seals writes made while locked at the next unlock', async () => {
        const disk = memoryStorage();
        const a = createSealedLocalStorage({ backing: () => disk, win: null });
        a.activate();
        const sealer = await createRecordSealer(key);
        await a.setSealer(sealer);
        a.setItem('proxion_muted_threads', '["t1"]');
        await a.flush();
        await a.setSealer(null);
        a.setItem('proxion_hidden_dms', '["did:key:zHidden"]');
        a.removeItem('proxion_muted_threads');
        await a.flush();
        expect(a.getItem('proxion_hidden_dms')).toBe('["did:key:zHidden"]');
        expect(rawDump(disk)).not.toContain('zHidden');
        await a.setSealer(sealer);
        await a.flush();

        const b = createSealedLocalStorage({ backing: () => disk, win: null });
        b.activate();
        await b.setSealer(await createRecordSealer(key));
        expect(b.getItem('proxion_hidden_dms')).toBe('["did:key:zHidden"]');
        expect(b.getItem('proxion_muted_threads')).toBe(null);
        expect(rawDump(disk)).not.toContain('zHidden');
    });

    it('cannot be opened with another key', async () => {
        const disk = memoryStorage();
        const a = createSealedLocalStorage({ backing: () => disk, win: null });
        a.activate();
        await a.setSealer(await createRecordSealer(key));
        a.setItem('proxion_display_name', 'Bob');
        await a.flush();
        const b = createSealedLocalStorage({ backing: () => disk, win: null });
        b.activate();
        await b.setSealer(await createRecordSealer(new Uint8Array(32).fill(9)));
        expect(b.getItem('proxion_display_name')).toBe(null);
    });

    it('lists sealed and plain names together, like localStorage', async () => {
        const disk = memoryStorage();
        disk.setItem('proxion_locale', 'de');
        const s = createSealedLocalStorage({ backing: () => disk, win: null });
        s.activate();
        await s.setSealer(await createRecordSealer(key));
        s.setItem('proxion_e2e_state_peer', 'x');
        const names = Array.from({ length: s.length }, (_, i) => s.key(i));
        expect(names.sort()).toEqual(['proxion_e2e_state_peer', 'proxion_locale']);
        for (let i = s.length - 1; i >= 0; i--) { const k = s.key(i); if (k.startsWith('proxion_e2e_')) s.removeItem(k); }
        expect(s.length).toBe(1);
    });

    it('takes another tab\'s sealed write from the storage event', async () => {
        const disk = memoryStorage();
        const listeners = [];
        const win = { addEventListener: (type, fn) => { if (type === 'storage') listeners.push(fn); } };
        const a = createSealedLocalStorage({ backing: () => disk, win });
        const b = createSealedLocalStorage({ backing: () => disk, win: null });
        a.activate(); b.activate();
        await a.setSealer(await createRecordSealer(key));
        await b.setSealer(await createRecordSealer(key));
        const before = new Map(disk.map);
        b.setItem('proxion_status_message', 'away');
        await b.flush();
        for (const [k, v] of disk.map) if (before.get(k) !== v) listeners.forEach(fn => fn({ key: k, newValue: v }));
        await new Promise(r => setTimeout(r, 20));
        expect(a.getItem('proxion_status_message')).toBe('away');
    });

    it('reports a failed durable write and keeps the old value; refresh reads another tab\'s writes', async () => {
        const disk = memoryStorage();
        const a = createSealedLocalStorage({ backing: () => disk, win: null });
        a.activate();
        await expect(a.setItemDurable('proxion_e2e_state_p', 'v0')).rejects.toThrow(/locked/);
        await a.setSealer(await createRecordSealer(key));
        await a.setItemDurable('proxion_e2e_state_p', 'v1');
        const realSet = disk.setItem;
        disk.setItem = () => { throw new Error('QuotaExceededError'); };
        await expect(a.setItemDurable('proxion_e2e_state_p', 'v2')).rejects.toThrow(/Quota/);
        disk.setItem = realSet;
        expect(a.getItem('proxion_e2e_state_p')).toBe('v1');

        const b = createSealedLocalStorage({ backing: () => disk, win: null });
        b.activate();
        await b.setSealer(await createRecordSealer(key));
        await b.setItemDurable('proxion_e2e_state_p', 'v3');
        await b.setItemDurable('proxion_e2e_state_q', 'q');
        expect(a.getItem('proxion_e2e_state_p')).toBe('v1');
        await a.refresh();
        expect(a.getItem('proxion_e2e_state_p')).toBe('v3');
        expect(a.getItem('proxion_e2e_state_q')).toBe('q');
    });

    it('classifies names', () => {
        for (const k of PLAIN_KEYS) expect(isPlainKey(k)).toBe(true);
        expect(isSealedName('proxion_display_name')).toBe(true);
        expect(isSealedName('proxion_applock_vault')).toBe(false);
        expect(isSealedName('proxion_nroom_e2e:x')).toBe(false);
        expect(isSealedName('oidc.state')).toBe(false);
        expect(isSealedName('unrelated')).toBe(false);
    });
});
