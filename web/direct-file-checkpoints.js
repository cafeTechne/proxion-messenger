// Retained receive prefixes are local bytes, never delivery receipts. A prefix
// digest detects local damage; only the complete manifest verifies file content.
import { directFileTransaction, DIRECT_CONTROL_LIMIT, directFileSealer, sealChunkRow, openChunkRow } from './direct-file-db.js';
import { directFileControl, directFilePrincipal, directFileScope, sameFilePrincipal, encodeDirectFileControl, decodeDirectFileControl, directFileId, DIRECT_FILE_BYTES } from './direct-file-protocol.js';
import { DIRECT_CHUNK_BYTES, decodeDirectFileChunk, validDirectFileEnd, verifyDirectFile, sameDirectFileGeneration } from './direct-file-frames.js';

export const DIRECT_CHECKPOINT_SCOPE_LIMIT = 2;
export const DIRECT_CHECKPOINT_OWNER_LIMIT = 8;
const MAX_CHUNKS = Math.ceil(DIRECT_FILE_BYTES / DIRECT_CHUNK_BYTES);
const ownerKey = self => JSON.stringify(['proxion-direct-file-checkpoints-v1', self.webId, self.deviceId]);
const rowKey = (scope, id) => JSON.stringify([scope, id]);
const digest = async bytes => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(n => n.toString(16).padStart(2, '0')).join('');
const tables = ['checkpoints', 'checkpoint_chunks', 'controls', 'inbox'];
export function createDirectFileCheckpoints({ dbApi = globalThis.indexedDB } = {}) {
    const run = (mode, work, current) => directFileTransaction(dbApi, tables, mode, work, current);
    function binding(value, self, current = () => true) {
        const offer = directFileControl(value, { allowExpired: true }), principal = directFilePrincipal(self);
        if (offer?.kind !== 'offer' || !principal || !sameFilePrincipal(principal, offer.to) || !current()) throw Error('Invalid receive checkpoint owner');
        const scope = directFileScope(principal, offer.from);
        return { offer, self: principal, scope, key: rowKey(scope, offer.transferId), owner: ownerKey(principal), current };
    }
    function validateHeader(header, b) {
        if (!header || header.key !== b.key || header.scope !== b.scope || header.owner !== b.owner || header.offerText !== encodeDirectFileControl(b.offer, { allowExpired: true })
            || !directFileId(header.sessionId) || !directFileId(header.acceptEventId) || !Number.isSafeInteger(header.bytes) || header.bytes < 0 || header.bytes > b.offer.file.size
            || !Number.isSafeInteger(header.chunks) || header.chunks < 0 || header.chunks > MAX_CHUNKS || header.chunks !== Math.ceil(header.bytes / DIRECT_CHUNK_BYTES)
            || typeof header.ended !== 'boolean' || header.ended && header.bytes !== b.offer.file.size) throw Object.assign(Error('Receive checkpoint changed'), { code: 'checkpoint_corrupt' });
    }
    const accepted = (control, b) => control?.kind === 'accept' && control.offerEventId === b.offer.eventId
        && control.transferId === b.offer.transferId && control.conversationId === b.offer.conversationId
        && sameFilePrincipal(control.from, b.self) && sameFilePrincipal(control.to, b.offer.from);
    function owned(stores, b, done, fail) {
        const request = stores.checkpoints.get(b.key);
        request.onsuccess = () => {
            const header = request.result; if (!header) { done(null); return; }
            try { validateHeader(header, b); } catch (error) { fail(error); return; }
            const accept = stores.controls.get(rowKey(b.scope, header.acceptEventId)), incoming = stores.inbox.get(rowKey(b.scope, b.offer.eventId));
            let a = false, i = false;
            const ready = () => {
                if (!a || !i) return;
                try {
                    const control = decodeDirectFileControl(accept.result?.text, { allowExpired: true });
                    if (!b.current() || !['ready', 'applied'].includes(incoming.result?.state) || incoming.result.text !== header.offerText
                        || !accepted(control, b) || control.eventId !== header.acceptEventId || control.sessionId !== header.sessionId) throw Error('Receive checkpoint authority changed');
                    done(header);
                } catch (error) { fail(error); }
            };
            accept.onsuccess = () => { a = true; ready(); }; incoming.onsuccess = () => { i = true; ready(); };
        };
    }
    async function begin({ offer, self, accept, current = () => true }) {
        const b = binding(offer, self, current), control = directFileControl(accept);
        if (!directFileControl(offer) || control?.kind !== 'accept' || !sameFilePrincipal(control.from, b.self) || !sameFilePrincipal(control.to, b.offer.from)
            || control.transferId !== b.offer.transferId || control.offerEventId !== b.offer.eventId || control.conversationId !== b.offer.conversationId) throw Error('Invalid checkpoint acceptance');
        const text = encodeDirectFileControl(control), offerText = encodeDirectFileControl(b.offer), row = { key: rowKey(b.scope, control.eventId), scope: b.scope,
            id: control.eventId, transferId: control.transferId, kind: 'accept', text, state: 'pending' };
        return run('readwrite', (stores, finish, fail) => {
            const requests = { header: stores.checkpoints.get(b.key), owners: stores.checkpoints.index('owner').getAll(b.owner),
                controls: stores.controls.index('scope').getAll(b.scope), incoming: stores.inbox.get(rowKey(b.scope, b.offer.eventId)) };
            let remaining = Object.keys(requests).length;
            for (const request of Object.values(requests)) request.onsuccess = () => {
                if (--remaining) return;
                try {
                    if (!current() || !['ready', 'applied'].includes(requests.incoming.result?.state) || requests.incoming.result.text !== offerText) throw Error('Unowned checkpoint offer');
                    const previous = requests.controls.result.find(item => item.id === control.eventId), header = requests.header.result;
                    if (previous && previous.text !== text || requests.controls.result.some(item => item.kind === 'accept' && item.transferId === b.offer.transferId && item.id !== control.eventId)) throw Error('Accepted checkpoint session changed');
                    if (header) { validateHeader(header, b); if (!previous || header.sessionId !== control.sessionId || header.acceptEventId !== control.eventId) throw Error('Receive checkpoint session changed'); finish(header); return; }
                    if (!previous && requests.controls.result.length >= DIRECT_CONTROL_LIMIT) { const error = Error('Direct file journal is full'); error.code = 'control_full'; throw error; }
                    if (requests.owners.result.length >= DIRECT_CHECKPOINT_OWNER_LIMIT || requests.owners.result.filter(item => item.scope === b.scope).length >= DIRECT_CHECKPOINT_SCOPE_LIMIT) {
                        const error = Error('Receive checkpoint storage is full'); error.code = 'checkpoint_full'; throw error;
                    }
                    const saved = { key: b.key, scope: b.scope, owner: b.owner, offerText, sessionId: control.sessionId, acceptEventId: control.eventId, bytes: 0, chunks: 0, ended: false };
                    stores.controls.put(previous || row); stores.checkpoints.put(saved); finish(saved);
                } catch (error) { fail(error); }
            };
        }, current);
    }
    async function info({ offer, self, current = () => true }) {
        const b = binding(offer, self, current);
        return run('readonly', (stores, finish, fail) => owned(stores, b, finish, fail), current);
    }
    async function append({ offer, self, sessionId, frame, generation = null, current = () => true }) {
        const b = binding(offer, self, current), chunk = decodeDirectFileChunk(frame);
        if (!directFileControl(offer) || !chunk || !directFileId(sessionId) || chunk.index >= MAX_CHUNKS || chunk.bytes.byteLength !== Math.min(DIRECT_CHUNK_BYTES, b.offer.file.size - chunk.index * DIRECT_CHUNK_BYTES)) throw Error('Invalid checkpoint chunk');
        const sealer = directFileSealer(), hash = await digest(chunk.bytes);
        // Received bytes are stored sealed (direct-file-db.js).
        const key = JSON.stringify([b.scope, b.offer.transferId, sessionId, chunk.index]);
        const stored = await sealChunkRow(sealer, { key, transfer: b.key, sessionId, index: chunk.index, bytes: chunk.bytes }, hash);
        if (!current()) throw Error('Checkpoint context changed');
        return run('readwrite', (stores, finish, fail) => owned(stores, b, header => {
            if (!header || header.sessionId !== sessionId || header.ended || chunk.index > header.chunks || !sameDirectFileGeneration(header.generation, generation)) { fail(Error('Checkpoint session or sequence changed')); return; }
            if (chunk.index < header.chunks) {
                const request = stores.checkpoint_chunks.get(key);
                request.onsuccess = () => {
                    const expected = request.result?.bytes instanceof ArrayBuffer ? hash : stored.digest;
                    if (!current() || request.result?.digest !== expected) { fail(Error('Checkpoint chunk replay changed')); return; }
                    finish(header);
                }; return;
            }
            stores.checkpoint_chunks.put(stored);
            const next = { ...header, bytes: header.bytes + chunk.bytes.byteLength, chunks: header.chunks + 1 }; stores.checkpoints.put(next); finish(next);
        }, fail), current);
    }
    async function load({ offer, self, current = () => true }) {
        const b = binding(offer, self, current), sealer = directFileSealer();
        const snapshot = await run('readonly', (stores, finish, fail) => owned(stores, b, header => {
            if (!header) { finish(null); return; }
            const request = stores.checkpoint_chunks.index('transfer').getAll(b.key, MAX_CHUNKS + 1);
            request.onsuccess = () => finish({ header, chunks: request.result });
        }, fail), current);
        if (!snapshot) return null;
        const { header, chunks } = snapshot; chunks.sort((a, z) => a.index - z.index);
        if (chunks.length !== header.chunks) throw Error('Checkpoint chunk count changed');
        const parts = []; let bytes = 0;
        for (let index = 0; index < chunks.length; index++) {
            const chunk = chunks[index];
            const opened = current() && chunk.transfer === b.key && chunk.sessionId === header.sessionId && chunk.index === index ? await openChunkRow(sealer, chunk, digest) : null;
            if (!current() || !opened?.digestOk || opened.bytes.byteLength !== Math.min(DIRECT_CHUNK_BYTES, b.offer.file.size - bytes)) throw Error('Checkpoint bytes changed');
            bytes += opened.bytes.byteLength; parts.push(opened.bytes);
        }
        if (!current() || bytes !== header.bytes) throw Error('Checkpoint position changed');
        const blob = new Blob(parts, { type: b.offer.file.mime });
        if (header.ended && !await verifyDirectFile(blob, b.offer.file, current)) throw Error('Checkpoint file changed');
        const prefixDigest = await digest(await blob.arrayBuffer());
        if (!current()) throw Error('Checkpoint context changed');
        return { ...header, blob, prefixDigest, complete: header.ended };
    }
    async function seal({ offer, self, sessionId, end, generation = null, current = () => true }) {
        const b = binding(offer, self, current);
        if (!validDirectFileEnd(end, b.offer, sessionId, generation)) throw Error('Invalid checkpoint end');
        const saved = await load({ offer, self, current });
        if (!saved || saved.sessionId !== sessionId || !sameDirectFileGeneration(saved.generation, generation) || saved.bytes !== b.offer.file.size || !await verifyDirectFile(saved.blob, b.offer.file, current)) throw Error('Incomplete checkpoint file');
        return run('readwrite', (stores, done, fail) => owned(stores, b, header => {
            if (!header || header.sessionId !== sessionId || header.bytes !== saved.bytes || header.chunks !== saved.chunks || !sameDirectFileGeneration(header.generation, generation)) { fail(Error('Checkpoint changed before finish')); return; }
            const next = { ...header, ended: true }; stores.checkpoints.put(next); done(next);
        }, fail), current);
    }
    async function drop({ offer, self, sessionId, current = () => true }) {
        const b = binding(offer, self, current);
        if (!directFileId(sessionId)) throw Error('Invalid checkpoint session');
        return run('readwrite', (stores, done, fail) => {
            const header = stores.checkpoints.get(b.key);
            header.onsuccess = () => {
                if (!header.result) { done(true); return; }
                // Cleanup authority comes from the authenticated offer and own
                // acceptance, independently of possibly damaged progress fields.
                const controls = stores.controls.index('scope').getAll(b.scope, DIRECT_CONTROL_LIMIT + 1), incoming = stores.inbox.get(rowKey(b.scope, b.offer.eventId));
                let remaining = 2;
                const ready = () => {
                    if (--remaining) return;
                    const accepts = controls.result.flatMap(row => {
                        const value = decodeDirectFileControl(row.text, { allowExpired: true });
                        return accepted(value, b) && row.id === value.eventId && row.key === rowKey(b.scope, value.eventId)
                            && ['pending', 'submitted'].includes(row.state) ? [value] : [];
                    });
                    if (!current() || controls.result.length > DIRECT_CONTROL_LIMIT || accepts.length !== 1 || accepts[0].sessionId !== sessionId
                        || !['ready', 'applied'].includes(incoming.result?.state) || incoming.result.text !== encodeDirectFileControl(b.offer, { allowExpired: true })) {
                        fail(Error('Checkpoint deletion authority changed')); return;
                    }
                    const request = stores.checkpoint_chunks.index('transfer').getAllKeys(b.key, MAX_CHUNKS + 1);
                    request.onsuccess = () => {
                        if (!current() || request.result.length > MAX_CHUNKS) { fail(Error('Checkpoint deletion changed')); return; }
                        for (const key of request.result) stores.checkpoint_chunks.delete(key);
                        stores.checkpoints.delete(b.key); done(true);
                    };
                };
                controls.onsuccess = incoming.onsuccess = ready;
            };
        }, current);
    }
    async function usage(self, current = () => true) {
        const principal = directFilePrincipal(self); if (!principal || !current()) throw Error('Invalid checkpoint inventory');
        return directFileTransaction(dbApi, 'checkpoints', 'readonly', (store, done, fail) => {
            const request = store.index('owner').getAll(ownerKey(principal), DIRECT_CHECKPOINT_OWNER_LIMIT + 1);
            request.onsuccess = () => {
                if (request.result.length > DIRECT_CHECKPOINT_OWNER_LIMIT || request.result.some(row => !Number.isSafeInteger(row.bytes) || row.bytes < 0 || row.bytes > DIRECT_FILE_BYTES)) { fail(Error('Checkpoint inventory limit')); return; }
                done({ count: request.result.length, bytes: request.result.reduce((sum, row) => sum + row.bytes, 0), limit: DIRECT_CHECKPOINT_OWNER_LIMIT, perScopeLimit: DIRECT_CHECKPOINT_SCOPE_LIMIT });
            };
        }, current);
    }
    return { begin, info, append, load, finish: seal, drop, usage };
}
