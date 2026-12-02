// Local sources and control outbox are separate stores. No pod I/O or receipt
// generation lives here. Writes complete only after their IDB transaction commits.
import { directFileId, directFileManifest, decodeDirectFileControl, directFileScope } from './direct-file-protocol.js';
import { isBlockedMagic } from './e2e-secondary.js';

const DATABASE = 'proxion-direct-files-v1';
export const DIRECT_SOURCE_LIMIT = 10;
export const DIRECT_OUTBOX_LIMIT = 128;
const key = (scope, id) => JSON.stringify([scope, id]);
function valid(scope, id) { return typeof scope === 'string' && scope.length > 0 && scope.length <= 8192 && directFileId(id); }
export function createDirectFileStore({ dbApi = globalThis.indexedDB } = {}) {
    async function run(table, mode, work, current = () => true) {
        if (!current() || !dbApi) throw Error('Direct file storage unavailable');
        const db = await new Promise((resolve, reject) => {
            let blocked = false;
            const request = dbApi.open(DATABASE, 1);
            request.onupgradeneeded = () => {
                request.result.createObjectStore('sources', { keyPath: 'key' }).createIndex('scope', 'scope');
                request.result.createObjectStore('controls', { keyPath: 'key' }).createIndex('scope', 'scope');
            };
            request.onsuccess = () => { if (blocked) request.result.close(); else resolve(request.result); };
            request.onerror = () => reject(request.error);
            request.onblocked = () => { blocked = true; reject(Error('Direct file database blocked')); };
        });
        try {
            if (!current()) throw Error('Direct file context changed');
            return await new Promise((resolve, reject) => {
                const tx = db.transaction(table, mode), objectStore = tx.objectStore(table);
                let result, problem;
                const fail = error => { problem = error; try { tx.abort(); } catch { /* Already completed. */ } };
                const finish = value => { result = value; };
                tx.oncomplete = () => current() ? resolve(result) : reject(Error('Direct file context changed'));
                tx.onerror = tx.onabort = () => reject(problem || tx.error || Error('Direct file storage failed'));
                try { work(objectStore, finish, fail, current); } catch (error) { fail(error); }
            });
        } finally { db.close(); }
    }
    async function get(table, scope, id, current) {
        if (!valid(scope, id)) throw Error('Invalid direct file storage key');
        return run(table, 'readonly', (objectStore, finish) => {
            const request = objectStore.get(key(scope, id)); request.onsuccess = () => finish(request.result || null);
        }, current);
    }
    async function put(table, row, limit, current) {
        return run(table, 'readwrite', (objectStore, finish, fail, active) => {
            const request = objectStore.index('scope').getAll(row.scope);
            request.onsuccess = () => {
                if (!active()) { fail(Error('Direct file context changed')); return; }
                const existing = request.result.find(item => item.key === row.key);
                const identity = item => table === 'controls' ? item.text : JSON.stringify(item.file);
                if (existing && identity(existing) !== identity(row)) { fail(Error('Direct file identity already retained')); return; }
                if (table === 'controls' && row.kind === 'offer' && request.result.some(item => item.scope === row.scope
                    && item.transferId === row.transferId && item.kind === 'offer' && item.id !== row.id)) {
                    fail(Error('Direct file offer already retained')); return;
                }
                if (!existing && request.result.filter(item => item.scope === row.scope).length >= limit) { fail(Error('Direct file store is full')); return; }
                const saved = existing || row;
                objectStore.put(saved); finish(saved);
            };
        }, current);
    }
    async function retainSource(scope, transferId, file, blob, current = () => true) {
        const manifest = directFileManifest(file);
        if (!valid(scope, transferId) || !manifest || !(blob instanceof Blob) || blob.size !== manifest.size || !current()) throw Error('Invalid direct file source');
        const bytes = await blob.arrayBuffer();
        if (!current() || bytes.byteLength !== manifest.size || isBlockedMagic(new Uint8Array(bytes))) throw Error('Invalid direct file source');
        const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('');
        if (!current() || digest !== manifest.digest) throw Error('Direct file source changed');
        return put('sources', { key: key(scope, transferId), scope, id: transferId, file: manifest, blob }, DIRECT_SOURCE_LIMIT, current);
    }
    async function putControl(scope, text, current = () => true) {
        const control = decodeDirectFileControl(text, { allowExpired: true });
        if (!control || scope !== directFileScope(control.from, control.to)) throw Error('Invalid direct file outbox control');
        return put('controls', { key: key(scope, control.eventId), scope, id: control.eventId,
            transferId: control.transferId, kind: control.kind, text, state: 'pending' }, DIRECT_OUTBOX_LIMIT, current);
    }
    async function submitted(scope, id, current = () => true) {
        if (!valid(scope, id)) throw Error('Invalid direct file storage key');
        return run('controls', 'readwrite', (objectStore, finish, fail, active) => {
            const request = objectStore.get(key(scope, id));
            request.onsuccess = () => {
                if (!active() || !request.result) { fail(Error('Direct file control unavailable')); return; }
                const row = { ...request.result, state: 'submitted' }; objectStore.put(row); finish(row);
            };
        }, current);
    }
    return { retainSource, putControl, submitted,
        source: (scope, id, current) => get('sources', scope, id, current),
        control: (scope, id, current) => get('controls', scope, id, current) };
}
