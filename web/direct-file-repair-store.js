// Durable consent and receive prefixes for a new repair exchange. Authority is
// rechecked against the original authenticated journals inside every mutation.
import { directFileTransaction, DIRECT_CONTROL_LIMIT, directFileSealer, sealChunkRow, openChunkRow } from './direct-file-db.js';
import { directFileControl, directFilePrincipal, directFileScope, sameFilePrincipal, decodeDirectFileControl,
    encodeDirectFileControl, DIRECT_RECOVERY_ATTEMPTS, DIRECT_FILE_BYTES } from './direct-file-protocol.js';
import { directRepairRequest, directRepairResponse, repairBinding } from './direct-file-repair-protocol.js';
import { directJournalAdmission, directControlDigest } from './direct-file-journal.js';
import { decodeDirectFileChunk, directFileDigest, validDirectFileEnd, verifyDirectFile, DIRECT_CHUNK_BYTES } from './direct-file-frames.js';

export const DIRECT_REPAIR_ACTIVE_LIMIT = 2;
export const DIRECT_REPAIR_CHECKPOINT_LIMIT = 8;
const key = (...parts) => JSON.stringify(parts), options = { allowExpired: true };
const tables = ['controls', 'inbox', 'archives', 'replays', 'repairs', 'repair_checkpoints', 'repair_chunks'];
export function directRepairAuthority(offer, self, outgoing, incoming, archive) {
    offer = directFileControl(offer, options); self = directFilePrincipal(self);
    if (offer?.kind !== 'offer' || !self || !sameFilePrincipal(self, offer.from) && !sameFilePrincipal(self, offer.to)) throw Error('Invalid file repair owner');
    const requester = sameFilePrincipal(self, offer.from), peer = requester ? offer.to : offer.from, scope = directFileScope(self, peer);
    const all = [...outgoing.map(row => ({ ...row, direction: 'out' })), ...incoming.map(row => ({ ...row, direction: 'in' })), ...(archive?.records || [])].flatMap(row => {
        if (row.scope !== scope || row.state !== (row.direction === 'out' ? 'submitted' : 'applied') && !(row.direction === 'in' && row.state === 'ready')) return [];
        const value = decodeDirectFileControl(row.text, options);
        return value?.v === 1 && row.id === value.eventId && value.transferId === offer.transferId && value.conversationId === offer.conversationId
            && sameFilePrincipal(value.from, row.direction === 'out' ? self : peer) && sameFilePrincipal(value.to, row.direction === 'out' ? peer : self)
            && (value.kind === 'offer' ? row.text === encodeDirectFileControl(offer, options) : value.offerEventId === offer.eventId) ? [value] : [];
    });
    if (!all.some(value => value.kind === 'offer')) throw Error('Original offer authority unavailable');
    const accepts = [...new Map(all.filter(value => value.kind === 'accept' && sameFilePrincipal(value.from, offer.to)).map(value => [value.eventId, value])).values()];
    const receipts = [...new Map(all.filter(value => value.kind === 'receipt' && sameFilePrincipal(value.from, offer.to)
        && accepts.length === 1 && value.sessionId === accepts[0].sessionId && value.digest === offer.file.digest && value.size === offer.file.size).map(value => [value.eventId, value])).values()];
    if (accepts.length !== 1 || receipts.length !== 1) throw Error('Original completion authority unavailable');
    return { offer, self, peer, scope, requester, receipt: receipts[0], original: key(scope, offer.transferId), owner: key('proxion-direct-file-repair-v1', self.webId, self.deviceId) };
}
export function createDirectFileRepairs({ dbApi = globalThis.indexedDB, keyRange = globalThis.IDBKeyRange } = {}) {
    const run = (mode, work, current) => directFileTransaction(dbApi, tables, mode, work, current);
    function binding(offer, self) {
        offer = directFileControl(offer, options); self = directFilePrincipal(self);
        if (offer?.kind !== 'offer' || !self || !sameFilePrincipal(self, offer.from) && !sameFilePrincipal(self, offer.to)) throw Error('Invalid file repair owner');
        const from = sameFilePrincipal(self, offer.from), peer = from ? offer.to : offer.from;
        return { offer, self, scope: directFileScope(self, peer), original: key(directFileScope(self, peer), offer.transferId),
            owner: key('proxion-direct-file-repair-v1', self.webId, self.deviceId) };
    }
    function read(stores, b, current, done, fail) {
        const requests = { outgoing: stores.controls.index('scope').getAll(b.scope, 129), incoming: stores.inbox.index('scope').getAll(b.scope, 257),
            archive: stores.archives.get(b.original), previous: stores.archives.index('original').getAll(b.original, 5),
            rows: stores.repairs.index('original').getAll(b.original, 5), checkpoint: stores.repair_checkpoints.get(b.original),
            total: stores.repairs.index('owner').count(b.owner), active: stores.repairs.index('active').getAll(keyRange.bound([b.owner, Date.now() + 1], [b.owner, Number.MAX_SAFE_INTEGER]), 3),
            checkpoints: stores.repair_checkpoints.index('owner').count(b.owner) };
        let left = Object.keys(requests).length;
        for (const request of Object.values(requests)) request.onsuccess = () => {
            if (--left) return;
            try {
                if (!current()) throw Error('File repair context changed');
                const data = Object.fromEntries(Object.entries(requests).map(([name, pendingRead]) => [name, pendingRead.result]));
                if (data.outgoing.length > 128 || data.incoming.length > 256 || data.rows.length > 4 || data.previous.length > 4 || data.total > 4096) throw Error('File repair inventory limit');
                const authority = directRepairAuthority(b.offer, b.self, data.outgoing, data.incoming, data.archive);
                const known = [...data.outgoing, ...data.incoming, ...data.previous.flatMap(row => row.records)].flatMap(row => {
                    const value = decodeDirectFileControl(row.text, options);
                    return directRepairRequest(authority.offer, authority.receipt, value, options) ? [value] : [];
                });
                data.attempt = Math.max(0, ...known.map(value => value.attempt), ...data.rows.map(row => decodeDirectFileControl(row.requestText, options)?.attempt || 0));
                done({ ...data, ...authority });
            } catch (error) { fail(error); }
        };
    }
    const denied = code => Object.assign(Error(code), { code });
    function rowFor(b, value) { return { key: key(b.scope, value.transferId), scope: b.scope, owner: b.owner, original: b.original, id: value.transferId,
        requestText: encodeDirectFileControl(value), responseText: null, used: false, closed: false, activeUntil: b.requester ? value.expiresAt : 0 }; }
    function saveControl(stores, b, value, inventory, digest, current, done, fail) {
        const text = encodeDirectFileControl(value), prior = inventory.outgoing.find(row => row.id === value.eventId);
        directJournalAdmission(stores, { scope: b.scope, direction: 'out', control: value, text, digest, now: Date.now() }, () => {
            try {
                if (!current()) throw Error('File repair context changed');
                if (prior && prior.text !== text) throw Error('File repair event identity changed');
                if (!prior && inventory.outgoing.length >= DIRECT_CONTROL_LIMIT) throw denied('control_full');
                stores.controls.put(prior || { key: key(b.scope, value.eventId), scope: b.scope, id: value.eventId,
                    transferId: value.transferId, kind: value.kind, text, state: 'pending' }); done();
            } catch (error) { fail(error); }
        }, fail);
    }
    async function inspect({ offer, self, current = () => true }) {
        const b = binding(offer, self); return run('readonly', (stores, done, fail) => read(stores, b, current, done, fail), current);
    }
    async function reserveRequest({ offer, self, control, current = () => true }) {
        const b = binding(offer, self), text = encodeDirectFileControl(control), digest = await directControlDigest(text);
        return run('readwrite', (stores, done, fail) => read(stores, b, current, inventory => {
            try {
                const value = directRepairRequest(offer, inventory.receipt, control);
                if (!inventory.requester || !value || value.attempt !== inventory.attempt + 1) throw Error('Invalid file repair request');
                if (inventory.total >= 4096 || inventory.active.length >= DIRECT_REPAIR_ACTIVE_LIMIT) throw denied('repair_full');
                const header = inventory.checkpoint;
                if (header?.ended || (header?.bytes || 0) !== value.bytes) throw Error('File repair prefix changed');
                if (!header && inventory.checkpoints >= DIRECT_REPAIR_CHECKPOINT_LIMIT) throw denied('repair_full');
                saveControl(stores, inventory, value, inventory, digest, current, () => {
                    const row = rowFor(inventory, value); stores.repairs.add(row);
                    stores.repair_checkpoints.put({ ...(header || { key: b.original, scope: b.scope, owner: b.owner, offerText: encodeDirectFileControl(offer, options),
                        bytes: 0, chunks: 0, ended: false }), request: key(b.scope, value.transferId), requestText: text, grantText: null });
                    done(row);
                }, fail);
            } catch (error) { fail(error); }
        }, fail), current);
    }
    async function receiveRequest({ offer, self, control, current = () => true }) {
        const b = binding(offer, self);
        return run('readwrite', (stores, done, fail) => read(stores, b, current, inventory => {
            try {
                const value = directRepairRequest(offer, inventory.receipt, control);
                if (inventory.requester || !value || !inventory.incoming.some(row => ['ready', 'applied'].includes(row.state) && row.text === encodeDirectFileControl(value))) throw Error('Unauthenticated file repair request');
                const prior = inventory.rows.find(row => row.id === value.transferId);
                if (prior) { if (prior.requestText !== encodeDirectFileControl(value)) throw Error('Changed file repair request'); done(prior); return; }
                if (inventory.rows.some(row => decodeDirectFileControl(row.requestText, options).attempt === value.attempt) || inventory.total >= 4096) throw denied('repair_full');
                const row = rowFor(inventory, value); stores.repairs.add(row); done(row);
            } catch (error) { fail(error); }
        }, fail), current);
    }
    async function respond({ offer, self, request: requestValue, control, current = () => true }) {
        const b = binding(offer, self), digest = await directControlDigest(encodeDirectFileControl(control));
        return run('readwrite', (stores, done, fail) => read(stores, b, current, inventory => {
            try {
                const value = directRepairResponse(requestValue, control), row = inventory.rows.find(candidate => candidate.id === requestValue.transferId);
                if (inventory.requester || !value || !directRepairRequest(offer, inventory.receipt, requestValue) || !row || row.requestText !== encodeDirectFileControl(requestValue) || row.closed || row.responseText) throw Error('File repair consent changed');
                if (value.kind === 'repair-grant' && inventory.active.length >= DIRECT_REPAIR_ACTIVE_LIMIT) throw denied('repair_full');
                saveControl(stores, inventory, value, inventory, digest, current, () => {
                    const saved = { ...row, responseText: encodeDirectFileControl(value), closed: value.kind === 'repair-refuse', activeUntil: value.kind === 'repair-grant' ? value.expiresAt : 0 };
                    stores.repairs.put(saved); done(saved);
                }, fail);
            } catch (error) { fail(error); }
        }, fail), current);
    }
    async function consume({ offer, self, request: requestValue, grant, current = () => true }) {
        const b = binding(offer, self);
        return run('readwrite', (stores, done, fail) => read(stores, b, current, inventory => {
            try {
                const value = directRepairResponse(requestValue, grant), row = inventory.rows.find(candidate => candidate.id === requestValue.transferId), text = encodeDirectFileControl(grant);
                if (!value || !directRepairRequest(offer, inventory.receipt, requestValue) || !row || row.requestText !== encodeDirectFileControl(requestValue) || row.closed) throw Error('File repair grant unavailable');
                if (row.used) { done({ fresh: false, row }); return; }
                const proof = (inventory.requester ? inventory.incoming : inventory.outgoing).some(proofRow => proofRow.text === text && (inventory.requester ? ['ready', 'applied'].includes(proofRow.state) : proofRow.state === 'submitted'));
                if (!proof || row.responseText && row.responseText !== text) throw Error('Unauthenticated file repair grant');
                const saved = { ...row, used: true, responseText: text, closed: grant.kind === 'repair-refuse', activeUntil: grant.kind === 'repair-grant' ? grant.expiresAt : 0 };
                stores.repairs.put(saved);
                if (inventory.requester && value.kind === 'repair-grant') {
                    if (!inventory.checkpoint || inventory.checkpoint.requestText !== row.requestText || inventory.checkpoint.bytes !== requestValue.bytes) throw Error('File repair prefix changed');
                    stores.repair_checkpoints.put({ ...inventory.checkpoint, grantText: text });
                }
                done({ fresh: true, row: saved });
            } catch (error) { fail(error); }
        }, fail), current);
    }
    async function close({ offer, self, request: requestValue, control = null, outcome = null, current = () => true }) {
        const b = binding(offer, self), digest = control ? await directControlDigest(encodeDirectFileControl(control)) : null;
        return run('readwrite', (stores, done, fail) => read(stores, b, current, inventory => {
            try {
                const row = inventory.rows.find(candidate => candidate.id === requestValue.transferId);
                if (!row || row.requestText !== encodeDirectFileControl(requestValue, options) || !directRepairRequest(offer, inventory.receipt, requestValue, options)) throw Error('File repair owner changed');
                const validOutcome = outcome === null ? null
                    : outcome === 'restored' && !control && inventory.requester && row.used ? 'restored'
                    : outcome === 'served' && !control && !inventory.requester && row.used
                        && inventory.incoming.some(proofRow => {
                            const parsed = decodeDirectFileControl(proofRow.text, options);
                            return ['ready', 'applied'].includes(proofRow.state) && parsed?.kind === 'repair-complete'
                                && repairBinding(requestValue, parsed) && parsed.digest === offer.file.digest && parsed.size === offer.file.size;
                        }) ? 'served'
                    : undefined;
                if (validOutcome === undefined) throw Error('Invalid file repair outcome');
                const commit = () => { const saved = { ...row, closed: true, activeUntil: 0, ...(control ? { cancelText: encodeDirectFileControl(control) } : {}), ...(validOutcome ? { outcome: validOutcome } : {}) }; stores.repairs.put(saved); done(saved); };
                if (!control) { commit(); return; }
                const permission = row.responseText ? decodeDirectFileControl(row.responseText, options) : null;
                if (control.kind !== 'repair-cancel' || !repairBinding(requestValue, control) || !sameFilePrincipal(control.from, self)
                    || !sameFilePrincipal(control.to, inventory.peer) || control.expiresAt > requestValue.expiresAt
                    || control.grantEventId !== null && (permission?.kind !== 'repair-grant' || permission.eventId !== control.grantEventId)) throw Error('Invalid file repair cancellation');
                saveControl(stores, inventory, control, inventory, digest, current, commit, fail);
            } catch (error) { fail(error); }
        }, fail), current);
    }
    function checkpointBinding(stores, b, current, done, fail) {
        const request = stores.repair_checkpoints.get(b.original);
        request.onsuccess = () => {
            try {
                if (!current()) throw Error('File repair context changed');
                const header = request.result;
                if (header && (header.offerText !== encodeDirectFileControl(b.offer, options) || !Number.isInteger(header.bytes) || header.bytes < 0 || header.bytes > b.offer.file.size
                    || !Number.isInteger(header.chunks) || header.chunks !== Math.ceil(header.bytes / DIRECT_CHUNK_BYTES) || header.bytes !== b.offer.file.size && header.bytes % DIRECT_CHUNK_BYTES
                    || typeof header.ended !== 'boolean' || header.ended && header.bytes !== b.offer.file.size)) throw denied('repair_checkpoint_failed');
                done(header || null);
            } catch (error) { fail(error); }
        };
    }
    async function load({ offer, self, current = () => true }) {
        const b = binding(offer, self), sealer = directFileSealer();
        const saved = await run('readonly', (stores, done, fail) => checkpointBinding(stores, b, current, header => {
            if (!header) { done(null); return; }
            const request = stores.repair_chunks.index('transfer').getAll(b.original, Math.ceil(DIRECT_FILE_BYTES / DIRECT_CHUNK_BYTES) + 2);
            request.onsuccess = () => done({ header, chunks: request.result.sort((a, z) => a.index - z.index) });
        }, fail), current);
        if (!saved) return null;
        let size = 0; const parts = [];
        for (let i = 0; i < saved.chunks.length; i++) {
            const chunk = saved.chunks[i];
            const opened = current() && chunk.index === i ? await openChunkRow(sealer, chunk, directFileDigest) : null;
            if (!current() || !opened?.digestOk || opened.bytes.byteLength !== Math.min(DIRECT_CHUNK_BYTES, offer.file.size - size)) throw denied('repair_checkpoint_failed');
            parts.push(opened.bytes); size += opened.bytes.byteLength;
        }
        if (size !== saved.header.bytes || saved.chunks.length !== saved.header.chunks) throw denied('repair_checkpoint_failed');
        const blob = new Blob(parts, { type: offer.file.mime });
        if (saved.header.ended && !await verifyDirectFile(blob, offer.file, current)) throw denied('repair_checkpoint_failed');
        return { ...saved.header, blob, prefixDigest: await directFileDigest(await blob.arrayBuffer()) };
    }
    async function append({ offer, self, request: requestValue, grant, frame, current = () => true }) {
        const b = binding(offer, self), chunk = decodeDirectFileChunk(frame);
        if (!chunk) throw denied('repair_checkpoint_failed');
        // Repaired bytes are stored sealed (direct-file-db.js).
        const stored = await sealChunkRow(directFileSealer(), { key: key(b.original, chunk.index), transfer: b.original, index: chunk.index, bytes: chunk.bytes }, await directFileDigest(chunk.bytes));
        return run('readwrite', (stores, done, fail) => checkpointBinding(stores, b, current, header => {
            try {
                if (!header || header.ended || header.requestText !== encodeDirectFileControl(requestValue, options) || header.grantText !== encodeDirectFileControl(grant, options)
                    || chunk.index !== header.chunks || chunk.bytes.byteLength !== Math.min(DIRECT_CHUNK_BYTES, offer.file.size - header.bytes)) throw denied('repair_checkpoint_failed');
                const row = stores.repairs.get(key(b.scope, requestValue.transferId));
                row.onsuccess = () => {
                    try {
                        if (!current() || !row.result?.used || row.result.closed || grant.expiresAt <= Date.now()) throw Error('File repair grant ended');
                        stores.repair_chunks.add(stored);
                        const saved = { ...header, chunks: header.chunks + 1, bytes: header.bytes + chunk.bytes.byteLength }; stores.repair_checkpoints.put(saved); done(saved);
                    } catch (error) { fail(error); }
                };
            } catch (error) { fail(error); }
        }, fail), current);
    }
    async function finish({ offer, self, request: requestValue, grant, synthetic, end, current = () => true }) {
        const b = binding(offer, self), saved = await load({ offer, self, current });
        if (!saved || !validDirectFileEnd(end, synthetic.offer, requestValue.eventId, { resumeEventId: requestValue.eventId, ackEventId: grant.eventId })
            || !await verifyDirectFile(saved.blob, offer.file, current)) throw denied('repair_checkpoint_failed');
        return run('readwrite', (stores, done, fail) => checkpointBinding(stores, b, current, header => {
            if (!header || header.bytes !== offer.file.size || header.requestText !== encodeDirectFileControl(requestValue, options) || header.grantText !== encodeDirectFileControl(grant, options)) { fail(denied('repair_checkpoint_failed')); return; }
            const row = stores.repairs.get(key(b.scope, requestValue.transferId));
            row.onsuccess = () => {
                if (!current() || !row.result?.used || row.result.closed || grant.expiresAt <= Date.now()) { fail(Error('File repair grant ended')); return; }
                const result = { ...header, ended: true }; stores.repair_checkpoints.put(result); done(result);
            };
        }, fail), current);
    }
    async function drop({ offer, self, current = () => true }) {
        const b = binding(offer, self);
        return run('readwrite', (stores, done) => {
            stores.repair_checkpoints.delete(b.original); const request = stores.repair_chunks.index('transfer').openCursor(b.original);
            request.onsuccess = () => { if (request.result) { request.result.delete(); request.result.continue(); } }; done(true);
        }, current);
    }
    return { inspect, request: reserveRequest, receiveRequest, respond, consume, close, load, append, finish, drop };
}
