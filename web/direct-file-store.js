// Local sources and control outbox are separate stores. No pod I/O or receipt
// generation lives here. Writes complete only after their IDB transaction commits.
import { directFileId, directFilePrincipal, directFileManifest, decodeDirectFileControl, directFileScope, sameFilePrincipal } from './direct-file-protocol.js';
import { isBlockedMagic } from './e2e-secondary.js';

import { directFileTransaction, DIRECT_CONTROL_LIMIT, DIRECT_SOURCE_REPORT_LIMIT, directFileSealer, sealSourceRow, openSourceRow } from './direct-file-db.js';
import { createDirectFileCheckpoints } from './direct-file-checkpoints.js';
import { createDirectFileRounds } from './direct-file-rounds.js';
import { createDirectFileJournal, directJournalAdmission, directControlDigest } from './direct-file-journal.js';
import { createDirectFileRepairs } from './direct-file-repair-store.js';
import { createDirectStreamCursors } from './direct-file-stream.js';
export const DIRECT_SOURCE_LIMIT = 10;
export const DIRECT_OUTBOX_LIMIT = DIRECT_CONTROL_LIMIT;
export const DIRECT_INBOX_LIMIT = 256;
const ownerKey = self => JSON.stringify(['proxion-direct-file-inbox-v1', self.webId, self.deviceId]);
const key = (scope, id) => JSON.stringify([scope, id]);
function valid(scope, id) { return typeof scope === 'string' && scope.length > 0 && scope.length <= 8192 && directFileId(id); }
export function createDirectFileStore({ dbApi = globalThis.indexedDB, keyRange = globalThis.IDBKeyRange } = {}) {
    const run = (tables, mode, work, current) => directFileTransaction(dbApi, tables, mode, work, current);
    async function get(table, scope, id, current) {
        if (!valid(scope, id)) throw Error('Invalid direct file storage key');
        const sealer = table === 'sources' ? directFileSealer() : null;
        const row = await run(table, 'readonly', (objectStore, finish) => {
            const request = objectStore.get(key(scope, id)); request.onsuccess = () => finish(request.result || null);
        }, current);
        return table === 'sources' ? openSourceRow(sealer, row) : row;
    }
    async function put(table, row, limit, current) {
        return run(table, 'readwrite', (objectStore, finish, fail, active) => {
            const request = objectStore.index('scope').getAll(row.scope);
            request.onsuccess = () => {
                if (!active()) { fail(Error('Direct file context changed')); return; }
                const existing = request.result.find(item => item.key === row.key);
                let saved;
                try { saved = admittedRow(table, row, request.result, existing, limit); } catch (error) { fail(error); return; }
                objectStore.put(saved); finish(saved);
            };
        }, current);
    }
    function admittedRow(table, row, rows, existing, limit) {
        const identity = item => table === 'sources' ? JSON.stringify(item.file) : item.text;
        if (existing && identity(existing) !== identity(row)) throw Error('Direct file identity already retained');
        if (table === 'controls' && row.kind === 'offer' && rows.some(item => item.scope === row.scope
            && item.transferId === row.transferId && item.kind === 'offer' && item.id !== row.id)) throw Error('Direct file offer already retained');
        if (table === 'controls' && row.kind === 'lease' && !existing && rows.filter(item => item.transferId === row.transferId && item.kind === 'lease').length >= DIRECT_SOURCE_REPORT_LIMIT)
            throw Object.assign(Error('Source report limit reached'), { code: 'availability_limit' });
        if (!existing && rows.length >= limit) {
            const error = Error('Direct file store is full'); error.code = table === 'sources' ? 'source_full' : 'control_full'; throw error;
        }
        // Exact reselection can repair damaged local bytes without changing the
        // retained manifest or resetting an already submitted control.
        return table === 'sources' ? row : existing || row;
    }
    async function sourceRow(scope, transferId, file, blob, current) {
        const manifest = directFileManifest(file);
        if (!valid(scope, transferId) || !manifest || !(blob instanceof Blob) || blob.size !== manifest.size || !current()) throw Error('Invalid direct file source');
        const bytes = await blob.arrayBuffer();
        if (!current() || bytes.byteLength !== manifest.size || isBlockedMagic(new Uint8Array(bytes))) throw Error('Invalid direct file source');
        const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('');
        if (!current() || digest !== manifest.digest) throw Error('Direct file source changed');
        // The file bytes are stored sealed (direct-file-db.js).
        return sealSourceRow(directFileSealer(), { key: key(scope, transferId), scope, id: transferId, file: manifest, blob }, bytes);
    }
    // The stored source as callers see it: the file bytes as a Blob.
    const sourceView = (row, blob) => {
        if (!row || row.sealedBlob === undefined) return row;
        const { sealedBlob: _sealed, ...rest } = row;
        return { ...rest, blob };
    };
    async function retainSource(scope, transferId, file, blob, current = () => true) {
        return sourceView(await put('sources', await sourceRow(scope, transferId, file, blob, current), DIRECT_SOURCE_LIMIT, current), blob);
    }
    async function admitOffer(scope, text, blob, current = () => true) {
        const control = decodeDirectFileControl(text);
        if (control?.kind !== 'offer' || scope !== directFileScope(control.from, control.to)) throw Error('Invalid direct file admission');
        const source = await sourceRow(scope, control.transferId, control.file, blob, current);
        const digest = await directControlDigest(text);
        const row = { key: key(scope, control.eventId), scope, id: control.eventId, transferId: control.transferId, kind: 'offer', text, state: 'pending' };
        return run(['sources', 'controls', 'archives', 'replays'], 'readwrite', (stores, finish, fail, active) => {
            directJournalAdmission(stores, { scope, direction: 'out', control, text, digest, now: Date.now() }, () => {
                const found = {};
                for (const name of ['sources', 'controls']) {
                    const request = stores[name].index('scope').getAll(scope);
                    request.onsuccess = () => {
                        found[name] = request.result; if (!found.sources || !found.controls) return;
                        try {
                            if (!active()) throw Error('Direct file context changed');
                            const savedSource = admittedRow('sources', source, found.sources, found.sources.find(item => item.key === source.key), DIRECT_SOURCE_LIMIT);
                            const savedControl = admittedRow('controls', row, found.controls, found.controls.find(item => item.key === row.key), DIRECT_OUTBOX_LIMIT);
                            stores.sources.put(savedSource); stores.controls.put(savedControl); finish(savedControl);
                        } catch (error) { fail(error); }
                    };
                }
            }, fail);
        }, current);
    }
    async function putControl(scope, text, current = () => true) {
        const control = decodeDirectFileControl(text, { allowExpired: true });
        if (!control || scope !== directFileScope(control.from, control.to)) throw Error('Invalid direct file outbox control');
        const digest = await directControlDigest(text), row = { key: key(scope, control.eventId), scope, id: control.eventId,
            transferId: control.transferId, kind: control.kind, text, state: 'pending' };
        return run(['controls', 'archives', 'replays'], 'readwrite', (stores, finish, fail, active) => {
            directJournalAdmission(stores, { scope, direction: 'out', control, text, digest, now: Date.now() }, () => {
                const request = stores.controls.index('scope').getAll(scope);
                request.onsuccess = () => {
                    try {
                        if (!active()) throw Error('Direct file context changed');
                        const saved = admittedRow('controls', row, request.result, request.result.find(item => item.key === row.key), DIRECT_OUTBOX_LIMIT);
                        stores.controls.put(saved); finish(saved);
                    } catch (error) { fail(error); }
                };
            }, fail);
        }, current);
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
    async function receiveControl(text, { self, authenticatedFrom, receiveId, current = () => true, allowExpired = false } = {}) {
        const control = decodeDirectFileControl(text, { allowExpired }), principal = directFilePrincipal(self);
        if (!control || !principal || !sameFilePrincipal(control.to, principal) || !sameFilePrincipal(control.from, authenticatedFrom)
            || typeof receiveId !== 'string' || !/^[a-f0-9]{64}$/.test(receiveId)) throw Error('Invalid incoming direct control');
        const scope = directFileScope(principal, control.from), owner = ownerKey(principal);
        const digest = await directControlDigest(text);
        const row = { key: key(scope, control.eventId), scope, owner, id: control.eventId, transferId: control.transferId, kind: control.kind, text, receiveId, state: 'pending' };
        return run(['inbox', 'archives', 'replays'], 'readwrite', (stores, finish, fail, active) => {
            directJournalAdmission(stores, { scope, direction: 'in', control, text, digest, now: Date.now() }, archived => {
                if (!active()) { fail(Error('Direct file context changed')); return; }
                if (archived) { finish({ ...row, state: 'applied', archived: true }); return; }
                const objectStore = stores.inbox;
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
            }, fail);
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
    function peerRange(self, peerWebId) {
        const principal = directFilePrincipal(self);
        if (!principal || !directFilePrincipal({ webId: peerWebId, deviceId: principal.deviceId }) || !keyRange) throw Error('Direct file inventory unavailable');
        // Scope strings are canonical JSON arrays. The closing peer quote and
        // comma keep this prefix bound to the exact account/device/conversation,
        // including offers addressed to an earlier device of the same peer.
        const prefix = JSON.stringify(['proxion-direct-file-v1', principal.webId, principal.deviceId, peerWebId]).slice(0, -1) + ',';
        return keyRange.bound(prefix, prefix + '\uffff');
    }
    async function outgoingTo(self, peerWebId, current = () => true) {
        const range = peerRange(self, peerWebId);
        return run('controls', 'readonly', (objectStore, finish, fail) => {
            const request = objectStore.index('scope').getAll(range, 513);
            request.onsuccess = () => request.result.length > 512 ? fail(Error('Direct file inventory limit')) : finish(request.result);
        }, current);
    }
    async function sourceUsage(self, peerWebId, current = () => true) {
        const range = peerRange(self, peerWebId);
        return run('sources', 'readonly', (objectStore, finish, fail) => {
            const request = objectStore.index('scope').getAll(range, 513);
            request.onsuccess = () => {
                if (request.result.length > 512) { fail(Error('Direct file inventory limit')); return; }
                const scopes = new Map(); let bytes = 0;
                for (const row of request.result) {
                    if (!directFileManifest(row.file)) { fail(Error('Invalid direct file inventory')); return; }
                    const usage = scopes.get(row.scope) || { scope: row.scope, count: 0, bytes: 0 };
                    usage.count++; usage.bytes += row.file.size; bytes += row.file.size; scopes.set(row.scope, usage);
                }
                finish({ count: request.result.length, bytes, perScopeLimit: DIRECT_SOURCE_LIMIT, scopes: [...scopes.values()] });
            };
        }, current);
    }
    async function retainedTo(self, peerWebId, current = () => true) {
        const range = peerRange(self, peerWebId);
        return run('sources', 'readonly', (objectStore, finish, fail) => {
            const request = objectStore.index('scope').getAll(range, 513);
            request.onsuccess = () => request.result.length > 512 ? fail(Error('Direct file inventory limit'))
                : finish(request.result.map(row => ({ scope: row.scope, id: row.id })));
        }, current);
    }
    async function removeSource(scope, id, current = () => true) {
        if (!valid(scope, id)) throw Error('Invalid direct file source key');
        return run('sources', 'readwrite', (objectStore, finish) => {
            objectStore.delete(key(scope, id)); finish(true);
        }, current);
    }
    return { checkpoints: createDirectFileCheckpoints({ dbApi }), streams: createDirectStreamCursors({ dbApi }), reconnects: createDirectFileRounds({ dbApi }), journal: createDirectFileJournal({ dbApi, keyRange }), repairs: createDirectFileRepairs({ dbApi, keyRange }), retainSource, admitOffer, putControl, submitted, receiveControl, incoming, outgoingTo, removeSource, sourceUsage, retainedTo,
        ready: (scope, id, current) => incomingState(scope, id, 'ready', current),
        applied: (scope, id, current) => incomingState(scope, id, 'applied', current),
        incomingControl: (scope, id, current) => get('inbox', scope, id, current),
        source: (scope, id, current) => get('sources', scope, id, current),
        control: (scope, id, current) => get('controls', scope, id, current) };
}
