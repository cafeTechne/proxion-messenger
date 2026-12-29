// Retire settled protocol metadata without touching bytes or encrypted outboxes.
// The caller holds the account/peer send lease; the final IDB transaction rechecks
// every typed row, receive state and checkpoint before deleting anything.
import { directFileTransaction } from './direct-file-db.js';
import { directFilePrincipal, sameFilePrincipal, directFileScope, decodeDirectFileControl } from './direct-file-protocol.js';
import { repairBinding } from './direct-file-repair-protocol.js';

export const DIRECT_ARCHIVE_LIMIT = 1024;
export const DIRECT_REPLAY_LIMIT = 4096;
export const DIRECT_RECENT_ARCHIVES = 64;
// What a finished transfer keeps: the offer, who took it and how it ended.
const ANCHORS = new Set(['offer', 'accept', 'receipt', 'cancel', 'decline', 'stream-offer', 'stream-accept', 'stream-resume', 'stream-complete', 'stream-cancel']);
const isOffer = kind => kind === 'offer' || kind === 'stream-offer';
export const directJournalKey = (...parts) => JSON.stringify(parts);
export const directJournalOwner = self => directJournalKey('proxion-direct-file-inbox-v1', self.webId, self.deviceId);
const peerKey = (self, peer) => directJournalKey(directJournalOwner(self), peer);
export async function directControlDigest(text) {
    return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

// Admission and retirement share an IDB transaction, so an old authenticated
// packet cannot recreate a hot row between archive creation and deletion.
export function directJournalAdmission(stores, { scope, direction, control, text, digest, now }, done, fail) {
    const event = directJournalKey(scope, direction, control.eventId), requests = [stores.archives.get(directJournalKey(scope, control.transferId)),
        stores.archives.index('events').get(event), stores.replays.get(event)];
    let left = requests.length;
    for (const request of requests) request.onsuccess = () => {
        if (--left) return;
        try {
            const [archive, prior, replay] = requests.map(item => item.result);
            if (prior && !prior.records.some(row => row.direction === direction && row.id === control.eventId && row.text === text)
                || replay && replay.expiresAt > now && replay.digest !== digest) throw Error('Direct file event identity changed');
            if (archive?.forgotten) {
                // Purged metadata: only the IDs remain, enough to swallow a replay
                // of this transfer until its offer would have expired anyway.
                const anchor = isOffer(control.kind) ? control.eventId : control.offerEventId;
                if (anchor !== archive.offerEventId || control.conversationId !== archive.conversationId) throw Error('Archived direct file identity changed');
                if (direction === 'out') throw Error('Direct file transfer is archived');
            } else if (archive) {
                const offer = decodeDirectFileControl(archive.offerText, { now, allowExpired: true });
                if (!offer || (archive.protocol === 'repair'
                    ? !repairBinding(offer, control) || control.kind === 'repair-request' && text !== archive.offerText
                    : isOffer(control.kind) ? text !== archive.offerText : control.offerEventId !== offer.eventId || control.conversationId !== offer.conversationId)) throw Error('Archived direct file identity changed');
                if (direction === 'out') throw Error('Direct file transfer is archived');
            }
            done(!!archive);
        } catch (error) { fail(error); }
    };
}

export function createDirectFileJournal({ dbApi = globalThis.indexedDB, keyRange = globalThis.IDBKeyRange } = {}) {
    const tables = ['controls', 'inbox', 'checkpoints', 'reconnects', 'archives', 'replays', 'repair_checkpoints'];
    const run = (mode, work, current) => directFileTransaction(dbApi, tables, mode, work, current);
    function binding(self, peer) {
        self = directFilePrincipal(self);
        if (!self || !directFilePrincipal({ webId: peer, deviceId: self.deviceId }) || !keyRange) throw Error('Invalid direct file journal owner');
        const prefix = JSON.stringify(['proxion-direct-file-v1', self.webId, self.deviceId, peer]).slice(0, -1) + ',';
        return { self, peer: peerKey(self, peer), owner: directJournalOwner(self), range: keyRange.bound(prefix, prefix + '\uffff') };
    }
    function read(stores, b, done, fail) {
        const requests = { outgoing: stores.controls.index('scope').getAll(b.range, 513), incoming: stores.inbox.index('owner').getAll(b.owner, 257),
            checkpoints: stores.checkpoints.index('owner').getAll(directJournalKey('proxion-direct-file-checkpoints-v1', b.self.webId, b.self.deviceId), 9), archives: stores.archives.index('owner').getAll(b.owner, DIRECT_ARCHIVE_LIMIT + 1),
            replays: stores.replays.index('owner').getAll(b.owner, DIRECT_REPLAY_LIMIT + 1),
            repairCheckpoints: stores.repair_checkpoints.index('owner').getAll(directJournalKey('proxion-direct-file-repair-v1', b.self.webId, b.self.deviceId), 9) };
        let left = Object.keys(requests).length;
        for (const request of Object.values(requests)) request.onsuccess = () => {
            if (--left) return;
            const result = Object.fromEntries(Object.entries(requests).map(([name, req]) => [name, req.result]));
            if (result.outgoing.length > 512 || result.incoming.length > 256 || result.checkpoints.length > 8
                || result.archives.length > DIRECT_ARCHIVE_LIMIT || result.replays.length > DIRECT_REPLAY_LIMIT || result.repairCheckpoints.length > 8) { fail(Error('Direct file journal inventory limit')); return; }
            try { done(result); } catch (error) { fail(error); }
        };
    }
    function candidates(b, inventory, stamp, protectedTransfers) {
        const groups = new Map();
        for (const [direction, rows] of [['out', inventory.outgoing], ['in', inventory.incoming]]) for (const row of rows) {
            if (!b.range.includes(row.scope)) continue;
            const transfer = directJournalKey(row.scope, row.transferId), group = groups.get(transfer) || [];
            group.push({ ...row, direction }); groups.set(transfer, group);
        }
        const result = [];
        for (const [transfer, records] of groups) {
            if (protectedTransfers.has(transfer) || inventory.checkpoints.some(row => row.key === transfer) || inventory.archives.some(row => row.key === transfer)
                || inventory.repairCheckpoints.some(row => row.key === transfer || row.request === transfer)) continue;
            if (records.some(row => row.state !== (row.direction === 'out' ? 'submitted' : 'applied'))) continue;
            const parsed = records.map(row => ({ row, control: decodeDirectFileControl(row.text, { now: stamp, allowExpired: true }) }));
            const offers = parsed.filter(item => isOffer(item.control?.kind) || item.control?.kind === 'repair-request');
            if (offers.length !== 1) continue;
            const offer = offers[0].control, repair = offer.kind === 'repair-request', peer = sameFilePrincipal(b.self, offer.from) ? offer.to : offer.from;
            if (!sameFilePrincipal(b.self, offer.from) && !sameFilePrincipal(b.self, offer.to)) continue;
            if (parsed.some(({ row, control: value }) => !value || row.key !== directJournalKey(row.scope, value.eventId) || row.id !== value.eventId
                || row.kind !== value.kind || row.transferId !== value.transferId || row.scope !== directFileScope(b.self, peer)
                || value.conversationId !== offer.conversationId || (repair ? !repairBinding(offer, value) : !isOffer(value.kind) && value.offerEventId !== offer.eventId)
                || !sameFilePrincipal(value.from, row.direction === 'out' ? b.self : peer) || !sameFilePrincipal(value.to, row.direction === 'out' ? peer : b.self))) continue;
            const stream = offer.kind === 'stream-offer';
            const accepts = parsed.filter(({ control }) => (stream ? ['stream-accept', 'stream-resume'].includes(control.kind) : control.kind === 'accept') && sameFilePrincipal(control.from, offer.to));
            const session = new Set(accepts.map(item => item.control.sessionId)).size === 1 ? accepts[0].control.sessionId : null;
            const ended = !repair && parsed.some(({ control }) => control.kind === 'cancel' || control.kind === 'stream-cancel'
                || control.kind === 'decline' && sameFilePrincipal(control.from, offer.to)
                || control.kind === (stream ? 'stream-complete' : 'receipt') && session !== null && sameFilePrincipal(control.from, offer.to)
                && control.sessionId === session && control.size === offer.file.size
                && (stream ? control.rootDigest === offer.file.rootDigest : control.digest === offer.file.digest));
            if (!ended && offer.expiresAt > stamp) continue;
            const anchor = row => ANCHORS.has(row.kind) || repair && row.kind !== 'repair-signal';
            const anchors = [...new Map(records.filter(anchor).map(row => [row.kind.startsWith('stream-') ? row.direction + row.kind : row.key, row])).values()];
            if (anchors.length > 16) continue;
            result.push({ key: transfer, scope: records[0].scope, owner: b.owner, peer: b.peer, transferId: offer.transferId,
                offerText: offers[0].row.text, compactedAt: stamp, records: anchors,
                ...(repair ? { protocol: 'repair', original: directJournalKey(records[0].scope, offer.originalTransferId) } : {}),
                events: anchors.map(row => directJournalKey(row.scope, row.direction, row.id)),
                snapshot: JSON.stringify(records), transient: parsed.filter(({ row, control }) => !anchors.some(kept => kept.key === row.key) && control.expiresAt > stamp).map(({ row, control }) => ({ row, expiresAt: control.expiresAt })), all: records });
        }
        return result;
    }
    async function compact(self, peer, { protectedTransfers = new Set(), now = Date.now(), current = () => true } = {}) {
        const b = binding(self, peer), protectedSet = new Set(protectedTransfers);
        const snapshot = await run('readonly', (stores, done, fail) => read(stores, b, done, fail), current);
        const prepared = candidates(b, snapshot, now, protectedSet);
        for (const candidate of prepared) for (const item of candidate.transient) item.digest = await directControlDigest(item.row.text);
        if (!current()) throw Error('Direct file context changed');
        return run('readwrite', (stores, done, fail, active) => read(stores, b, inventory => {
            try {
                if (!active()) throw Error('Direct file context changed');
                const fresh = candidates(b, inventory, now, protectedSet);
                const selected = prepared.filter(item => fresh.some(row => row.key === item.key && row.snapshot === item.snapshot));
                const live = inventory.replays.filter(row => row.expiresAt > now), liveKeys = new Set(live.map(row => row.key));
                const fingerprints = selected.flatMap(item => item.transient.map(({ row, digest, expiresAt }) => ({ key: directJournalKey(row.scope, row.direction, row.id), owner: b.owner, digest, expiresAt })));
                if (inventory.archives.length + selected.length > DIRECT_ARCHIVE_LIMIT || new Set([...liveKeys, ...fingerprints.map(row => row.key)]).size > DIRECT_REPLAY_LIMIT) throw Object.assign(Error('Direct file archive is full'), { code: 'archive_full' });
                for (const row of inventory.replays) if (row.expiresAt <= now) stores.replays.delete(row.key);
                for (const candidate of selected) {
                    const { snapshot: _snapshot, transient: _transient, all, ...archive } = candidate;
                    stores.archives.add(archive);
                    for (const row of all) stores[row.direction === 'out' ? 'controls' : 'inbox'].delete(row.key);
                    const cursor = stores.reconnects.index('transfer').openCursor(candidate.key);
                    cursor.onsuccess = () => { if (cursor.result) { cursor.result.delete(); cursor.result.continue(); } };
                }
                for (const row of fingerprints) stores.replays.put(row);
                done({ archived: selected.length, removed: selected.reduce((count, row) => count + row.all.length, 0), transfers: selected.map(row => row.key) });
            } catch (error) { fail(error); }
        }, fail), current);
    }
    async function usage(self, peer, current) {
        const b = binding(self, peer);
        return run('readonly', (stores, done, fail) => read(stores, b, rows => {
            // One file leaves several control records (offer, accept, receipt), so count files.
            const files = new Set([...rows.outgoing, ...rows.incoming].filter(row => b.range.includes(row.scope)).map(row => row.transferId));
            for (const row of rows.archives) if (row.peer === b.peer && row.protocol !== 'repair' && !row.forgotten) files.add(row.transferId);
            done({ outgoing: rows.outgoing.length, incoming: rows.incoming.length, transfers: files.size,
                archived: rows.archives.length, archiveLimit: DIRECT_ARCHIVE_LIMIT });
        }, fail), current);
    }
    async function recent(self, peer, current) {
        const b = binding(self, peer);
        return run('readonly', (stores, done) => {
            const result = [], request = stores.archives.index('peerDate').openCursor(keyRange.bound([b.peer, 0], [b.peer, Number.MAX_SAFE_INTEGER]), 'prev');
            request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor) { done(result); return; }
                const row = cursor.value;
                if (row.protocol !== 'repair' && !row.forgotten && (result.length < DIRECT_RECENT_ARCHIVES
                    || decodeDirectFileControl(row.offerText, { allowExpired: true })?.kind === 'stream-offer')) result.push(row);
                cursor.continue();
            };
        }, current);
    }
    async function lookup(self, peer, transferId, current) {
        const b = binding(self, peer);
        return run('readonly', (stores, done, fail) => {
            const request = stores.archives.index('lookup').getAll([b.peer, transferId], 2);
            request.onsuccess = () => request.result.length > 1 ? fail(Error('Ambiguous direct file archive')) : done(request.result[0]?.forgotten ? null : request.result[0] || null);
        }, current);
    }
    // Contacts with live (uncompacted) journal rows on this device.
    async function peers(self, current) {
        self = directFilePrincipal(self);
        if (!self || !keyRange) throw Error('Invalid direct file journal owner');
        const prefix = JSON.stringify(['proxion-direct-file-v1', self.webId, self.deviceId]).slice(0, -1) + ',', owner = directJournalOwner(self);
        return run('readonly', (stores, done) => {
            const requests = [stores.controls.index('scope').getAll(keyRange.bound(prefix, prefix + '\uffff'), 513), stores.inbox.index('owner').getAll(owner, 257)];
            let left = requests.length;
            for (const request of requests) request.onsuccess = () => {
                if (--left) return;
                const found = new Set();
                for (const row of requests.flatMap(item => item.result)) {
                    try { const parts = JSON.parse(row.scope); if (parts[1] === self.webId && parts[2] === self.deviceId && typeof parts[3] === 'string') found.add(parts[3]); } catch { /* Not a direct file scope. */ }
                }
                done([...found]);
            };
        }, current);
    }
    // Self-deleting metadata: archived transfers whose offer was made at or before
    // `cutoff` lose their file name, size, digest and records. Until the offer
    // expires, a tombstone with only random IDs keeps a re-delivered control from
    // reviving the transfer; after that the decoder refuses it and the row goes.
    async function purge(self, { cutoff, peer = null, keep = new Set(), saved = new Set(), now = Date.now(), current = () => true } = {}) {
        self = directFilePrincipal(self);
        if (!self || !Number.isSafeInteger(cutoff)) throw Error('Invalid direct file purge');
        const owner = directJournalOwner(self);
        return run('readwrite', (stores, done, fail, active) => {
            const archives = stores.archives.index('owner').getAll(owner, DIRECT_ARCHIVE_LIMIT + 1), replays = stores.replays.index('owner').getAll(owner, DIRECT_REPLAY_LIMIT + 1);
            let left = 2;
            const finish = () => {
                if (--left) return;
                try {
                    if (!active()) throw Error('Direct file context changed');
                    const removed = [], dropped = [];
                    for (const row of archives.result) {
                        if (row.forgotten) { if (row.expiresAt <= now) stores.archives.delete(row.key); continue; }
                        const offer = decodeDirectFileControl(row.offerText, { now, allowExpired: true });
                        const finished = (row.records || []).some(record => record.kind === 'stream-complete');
                        if (peer && (!offer || (sameFilePrincipal(self, offer.from) ? offer.to : offer.from).webId !== peer)) continue;
                        if (keep.has(row.transferId)) continue;
                        // The card of a received large file is the way to its only copy.
                        if (offer?.kind === 'stream-offer' && finished && saved.has(row.transferId)) continue;
                        if ((offer ? offer.createdAt : row.compactedAt) > cutoff || row.protocol === 'repair' && offer && offer.expiresAt > now) continue;
                        removed.push(row.key);
                        if (offer?.kind === 'stream-offer' && sameFilePrincipal(self, offer.to)) dropped.push({ offer, self });
                        if (!offer || offer.expiresAt <= now) { stores.archives.delete(row.key); continue; }
                        stores.archives.put({ key: row.key, scope: row.scope, owner: row.owner, peer: row.peer, transferId: row.transferId, compactedAt: row.compactedAt,
                            forgotten: true, offerEventId: offer.eventId, conversationId: offer.conversationId, expiresAt: offer.expiresAt });
                    }
                    for (const row of replays.result) if (row.expiresAt <= now) stores.replays.delete(row.key);
                    done({ removed, dropped });
                } catch (error) { fail(error); }
            };
            archives.onsuccess = finish; replays.onsuccess = finish;
        }, current);
    }
    // Connection setup messages carry network addresses and are refused once they
    // expire (two minutes), so an expired one is only a liability on disk.
    async function purgeSignals(now = Date.now(), current = () => true) {
        return run('readwrite', stores => {
            for (const table of ['controls', 'inbox']) {
                const request = stores[table].index('scope').openCursor();
                request.onsuccess = () => {
                    const cursor = request.result;
                    if (!cursor) return;
                    const control = decodeDirectFileControl(cursor.value.text, { now, allowExpired: true });
                    if (control?.kind.endsWith('signal') && control.expiresAt <= now) cursor.delete();
                    cursor.continue();
                };
            }
        }, current);
    }
    return { compact, usage, recent, lookup, peers, purge, purgeSignals };
}
