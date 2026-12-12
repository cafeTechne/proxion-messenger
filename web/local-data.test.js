import { IDBFactory } from 'fake-indexeddb';
import { describe, it, expect } from 'vitest';
import { resetLocalData } from './local-data.js';

const storage = entries => {
    const map = new Map(entries);
    return { get length() { return map.size; }, key: i => [...map.keys()][i],
        getItem: key => map.get(key), removeItem: key => map.delete(key) };
};
async function seed(api, name) {
    return new Promise(resolve => {
        const req = api.open(name, 1);
        req.onupgradeneeded = () => req.result.createObjectStore('rows');
        req.onsuccess = () => {
            const db = req.result, tx = db.transaction('rows', 'readwrite');
            tx.objectStore('rows').put('keep or clear', 'row');
            tx.oncomplete = () => resolve(db);
        };
    });
}
const count = db => new Promise(resolve => {
    const req = db.transaction('rows').objectStore('rows').count();
    req.onsuccess = () => resolve(req.result);
});
describe('scoped local reset', () => {
    it('closes late opens after a blocked reset without clearing newly available data', async () => {
        const local = storage([]), session = storage([]);
        let request;
        const databases = {
            databases: async () => [{ name: 'proxion-identity' }],
            open() { request = {}; queueMicrotask(() => request.onblocked()); return request; },
        };
        expect(await resetLocalData({ local, session, databases })).toBe(false);
        let closed = false, cleared = false;
        request.result = { objectStoreNames: ['keys'], close() { closed = true; },
            transaction() { return { objectStore: () => ({ clear() { cleared = true; } }) }; } };
        request.onsuccess();
        expect(closed).toBe(true);
        expect(cleared).toBe(false);
    });
    it('clears Proxion accounts with live connections and preserves unrelated app storage', async () => {
        const api = new IDBFactory();
        const ours = await seed(api, 'proxion-dm-history::alice');
        const otherAccount = await seed(api, 'proxion-e2e-keys');
        const theirs = await seed(api, 'other-app');
        const similar = await seed(api, 'proxion-dm-history-unrelated');
        const local = storage([['proxion_identity_did', 'secret'], ['soundEnabled', '1'], ['other', 'preserve'], ['inrupt:other-session', 'preserve']]);
        const session = storage([['proxion_pending_join', 'secret'], ['other', 'preserve']]);
        expect(await resetLocalData({ local, session, databases: api })).toBe(true);
        expect(await count(ours)).toBe(0);
        expect(await count(otherAccount)).toBe(0);
        expect(await count(theirs)).toBe(1);
        expect(await count(similar)).toBe(1);
        expect(local.getItem('proxion_identity_did')).toBeUndefined();
        expect(local.getItem('other')).toBe('preserve');
        expect(local.getItem('inrupt:other-session')).toBe('preserve');
        expect(session.getItem('other')).toBe('preserve');
        for (const db of [ours, otherAccount, theirs, similar]) db.close();
    });
    it('reports incomplete enumeration and denied storage rather than false success', async () => {
        const api = new IDBFactory();
        api.databases = undefined;
        const local = storage([]), session = storage([]);
        expect(await resetLocalData({ local, session, databases: api })).toBe(false);
        expect(await resetLocalData({ local: { get length() { throw Error('denied'); } }, session, databases: new IDBFactory() })).toBe(false);
    });
});

describe('local reset and received large files', () => {
    it('also wipes stream files from private file storage and reports a failure', async () => {
        const { resetLocalData } = await import('./local-data.js');
        const removeStreamFiles = vi.fn(async () => true);
        const memory = () => { const d = new Map(); return { get length() { return d.size; }, key: i => [...d.keys()][i] ?? null, getItem: k => d.get(k) ?? null, setItem: (k, v) => d.set(k, v), removeItem: k => d.delete(k) }; };
        const databases = { databases: async () => [], deleteDatabase: () => ({}) };
        expect(await resetLocalData({ local: memory(), session: memory(), databases, removeStreamFiles })).toBe(true);
        expect(removeStreamFiles).toHaveBeenCalledTimes(1);
        expect(await resetLocalData({ local: memory(), session: memory(), databases, removeStreamFiles: async () => false })).toBe(false);
    });
});
