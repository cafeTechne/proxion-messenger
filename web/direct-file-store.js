// Local sources and control outbox are separate stores. No pod I/O or receipt
// generation lives here. Writes complete only after their IDB transaction commits.
import { directFileId, directFilePrincipal, directFileManifest, decodeDirectFileControl, directFileScope, sameFilePrincipal } from './direct-file-protocol.js';
import { isBlockedMagic } from './e2e-secondary.js';

const DATABASE = 'proxion-direct-files-v1';
export const DIRECT_SOURCE_LIMIT = 10;
export const DIRECT_OUTBOX_LIMIT = 128;
export const DIRECT_INBOX_LIMIT = 256;
const ownerKey = self => JSON.stringify(['proxion-direct-file-inbox-v1', self.webId, self.deviceId]);
const key = (scope, id) => JSON.stringify([scope, id]);
function valid(scope, id) { return typeof scope === 'string' && scope.length > 0 && scope.length <= 8192 && directFileId(id); }
export function createDirectFileStore({ dbApi = globalThis.indexedDB, keyRange = globalThis.IDBKeyRange } = {}) {
    async function run(table, mode, work, current = () => true) {
        if (!current() || !dbApi) throw Error('Direct file storage unavailable');
        const db = await new Promise((resolve, reject) => {
            let blocked = false;
            const request = dbApi.open(DATABASE, 2);
            request.onupgradeneeded = () => {
                for (const name of ['sources', 'controls']) if (!request.result.objectStoreNames.contains(name)) {
                    request.result.createObjectStore(name, { keyPath: 'key' }).createIndex('scope', 'scope');
                }
                if (!request.result.objectStoreNames.contains('inbox')) {
                    const inbox = request.result.createObjectStore('inbox', { keyPath: 'key' });
                    inbox.createIndex('scope', 'scope'); inbox.createIndex('owner', 'owner');
                }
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
                const identity = item => table === 'sources' ? JSON.stringify(item.file) : item.text;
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
    async function receiveControl(text, { self, authenticatedFrom, receiveId, current = () => true } = {}) {
        const control = decodeDirectFileControl(text), principal = directFilePrincipal(self);
        if (!control || !principal || !sameFilePrincipal(control.to, principal) || !sameFilePrincipal(control.from, authenticatedFrom)
            || typeof receiveId !== 'string' || !/^[a-f0-9]{64}$/.test(receiveId)) throw Error('Invalid incoming direct control');
        const scope = directFileScope(principal, control.from), owner = ownerKey(principal);
        const row = { key: key(scope, control.eventId), scope, owner, id: control.eventId, transferId: control.transferId, kind: control.kind, text, receiveId, state: 'pending' };
        return run('inbox', 'readwrite', (objectStore, finish, fail, active) => {
            const request = objectStore.index('owner').getAll(owner);
            request.onsuccess = () => {
                if (!active()) { fail(Error('Direct file context changed')); return; }
                const existing = request.result.find(item => item.key === row.key);
                if (existing && existing.text !== row.text) { fail(Error('Incoming direct control identity changed')); return; }
                if (row.kind === 'offer' && request.result.some(item => item.scope === row.scope && item.kind === 'offer'
                    && item.transferId === row.transferId && item.id !== row.id)) { fail(Error('Incoming offer already retained')); return; }
                if (!existing && request.result.length >= DIRECT_INBOX_LIMIT) { fail(Error('Direct file inbox is full')); return; }
                objectStore.put(existing || row); finish(existing || row);
            };
        }, current);
    }
    async function incoming(self, current = () => true) {
        const principal = directFilePrincipal(self); if (!principal) throw Error('Invalid incoming owner');
        return run('inbox', 'readonly', (objectStore, finish) => {
            const request = objectStore.index('owner').getAll(ownerKey(principal));
            request.onsuccess = () => finish(request.result);
        }, current);
    }
    async function incomingState(scope, id, state, current = () => true) {
        if (!valid(scope, id)) throw Error('Invalid direct file inbox key');
        return run('inbox', 'readwrite', (objectStore, finish, fail, active) => {
            const request = objectStore.get(key(scope, id));
            request.onsuccess = () => {
                if (!active() || !request.result) { fail(Error('Incoming direct control unavailable')); return; }
                if (state === 'applied' && request.result.state === 'pending') { fail(Error('Incoming control recovery is unfinished')); return; }
                const row = { ...request.result, state: request.result.state === 'applied' ? 'applied' : state }; objectStore.put(row); finish(row);
            };
        }, current);
    }
    async function outgoingTo(self, peerWebId, current = () => true) {
        const principal = directFilePrincipal(self);
        if (!principal || !directFilePrincipal({ webId: peerWebId, deviceId: principal.deviceId }) || !keyRange) throw Error('Direct file inventory unavailable');
        // Scope strings are canonical JSON arrays. The closing peer quote and
        // comma keep this prefix bound to the exact account/device/conversation,
        // including offers addressed to an earlier device of the same peer.
        const prefix = JSON.stringify(['proxion-direct-file-v1', principal.webId, principal.deviceId, peerWebId]).slice(0, -1) + ',';
        return run('controls', 'readonly', (objectStore, finish, fail) => {
            const request = objectStore.index('scope').getAll(keyRange.bound(prefix, prefix + '\uffff'), 513);
            request.onsuccess = () => request.result.length > 512 ? fail(Error('Direct file inventory limit')) : finish(request.result);
        }, current);
    }
    async function removeSource(scope, id, current = () => true) {
        if (!valid(scope, id)) throw Error('Invalid direct file source key');
        return run('sources', 'readwrite', (objectStore, finish) => {
            objectStore.delete(key(scope, id)); finish(true);
        }, current);
    }
    return { retainSource, putControl, submitted, receiveControl, incoming, outgoingTo, removeSource,
        ready: (scope, id, current) => incomingState(scope, id, 'ready', current),
        applied: (scope, id, current) => incomingState(scope, id, 'applied', current),
        incomingControl: (scope, id, current) => get('inbox', scope, id, current),
        source: (scope, id, current) => get('sources', scope, id, current),
        control: (scope, id, current) => get('controls', scope, id, current) };
}
