// Monotone reconnect admission. Old connection identities remain consumed across
// reload. Prepared controls and ratchet jobs are never erased here.
import { directFileTransaction, DIRECT_CONTROL_LIMIT } from './direct-file-db.js';
import { directFileControl, directFilePrincipal, directFileScope, sameFilePrincipal,
    encodeDirectFileControl, decodeDirectFileControl, directFileResumeRequest, directFileResumePair, directFileResumeResponse, DIRECT_RESUME_ATTEMPTS } from './direct-file-protocol.js';
import { createDirectFileCheckpoints } from './direct-file-checkpoints.js';

const key = (...parts) => JSON.stringify(parts);
const options = { allowExpired: true };
const tables = ['reconnects', 'controls', 'inbox', 'checkpoints'];
export function createDirectFileRounds({ dbApi = globalThis.indexedDB } = {}) {
    const checkpoints = createDirectFileCheckpoints({ dbApi });
    const run = (mode, work, current) => directFileTransaction(dbApi, tables, mode, work, current);
    function binding(offer, self) {
        offer = directFileControl(offer, options); self = directFilePrincipal(self);
        if (offer?.kind !== 'offer' || !self || !sameFilePrincipal(self, offer.from) && !sameFilePrincipal(self, offer.to)) throw Error('Invalid reconnect owner');
        const peer = sameFilePrincipal(self, offer.from) ? offer.to : offer.from, scope = directFileScope(self, peer);
        return { offer, self, peer, scope, transfer: key(scope, offer.transferId), recipient: sameFilePrincipal(self, offer.to) };
    }
    function read(stores, b, current, done, fail) {
        const requests = { controls: stores.controls.index('scope').getAll(b.scope, DIRECT_CONTROL_LIMIT + 1),
            inbox: stores.inbox.index('scope').getAll(b.scope, 257), rows: stores.reconnects.index('transfer').getAll(b.transfer, DIRECT_RESUME_ATTEMPTS + 1) };
        let remaining = 3;
        for (const operation of Object.values(requests)) operation.onsuccess = () => {
            if (--remaining) return;
            try {
                if (!current() || requests.controls.result.length > DIRECT_CONTROL_LIMIT || requests.inbox.result.length > 256
                    || requests.rows.result.length > DIRECT_RESUME_ATTEMPTS) throw Error('Reconnect inventory changed');
                const controls = requests.controls.result, inbox = requests.inbox.result;
                const records = [...controls.map(row => ({ ...row, own: true })), ...inbox.filter(row => ['ready', 'applied'].includes(row.state)).map(row => ({ ...row, own: false }))]
                    .flatMap(row => {
                        const control = decodeDirectFileControl(row.text, options);
                        return control && control.transferId === b.offer.transferId && control.conversationId === b.offer.conversationId
                            && (control.kind === 'offer' ? control.eventId === b.offer.eventId : control.offerEventId === b.offer.eventId)
                            && sameFilePrincipal(control.from, row.own ? b.self : b.peer) && sameFilePrincipal(control.to, row.own ? b.peer : b.self)
                            && row.id === control.eventId && row.key === key(b.scope, control.eventId) ? [{ ...row, control }] : [];
                    });
                if (!records.some(row => row.control.kind === 'offer' && row.text === encodeDirectFileControl(b.offer, options))) throw Error('Reconnect offer authority missing');
                const accepts = records.filter(row => row.control.kind === 'accept' && sameFilePrincipal(row.control.from, b.offer.to));
                if (accepts.length !== 1) throw Error('Reconnect acceptance unavailable');
                const ended = records.some(row => ['cancel', 'decline'].includes(row.control.kind)
                    || row.control.kind === 'receipt' && row.control.sessionId === accepts[0].control.sessionId && row.control.digest === b.offer.file.digest && row.control.size === b.offer.file.size);
                const rows = requests.rows.result.sort((a, z) => a.attempt - z.attempt);
                for (let i = 0; i < rows.length; i++) {
                    const row = rows[i], request = decodeDirectFileControl(row.requestText, options), ack = row.responseText ? decodeDirectFileControl(row.responseText, options) : null;
                    if (!directFileResumeRequest(b.offer, request, options) || request.sessionId !== accepts[0].control.sessionId || row.attempt !== request.attempt
                        || row.key !== key(b.scope, b.offer.transferId, row.attempt) || row.transfer !== b.transfer || typeof row.used !== 'boolean'
                        || i && row.attempt === rows[i - 1].attempt || row.used !== !!row.responseText || row.responseText && !directFileResumeResponse(b.offer, request, ack, options) || ack?.kind === 'resume-accept' && !directFileResumePair(b.offer, request, ack, options)) throw Error('Reconnect journal changed');
                }
                done({ records, rows, controls, ended, accept: accepts[0].control, latest: rows.at(-1) || null });
            } catch (error) { fail(error); }
        };
    }
    function saveControl(stores, b, control, inventory) {
        const text = encodeDirectFileControl(control), prior = inventory.controls.find(row => row.id === control.eventId);
        if (prior && prior.text !== text) throw Error('Reconnect event changed');
        if (!prior && inventory.controls.length >= DIRECT_CONTROL_LIMIT) throw Object.assign(Error('Direct file journal is full'), { code: 'control_full' });
        if (!prior) stores.controls.put({ key: key(b.scope, control.eventId), scope: b.scope, id: control.eventId,
            transferId: b.offer.transferId, kind: control.kind, text, state: 'pending' });
        return text;
    }
    async function inspect({ offer, self, current = () => true }) {
        const b = binding(offer, self);
        return run('readonly', (stores, done, fail) => read(stores, b, current, inventory => done(inventory), fail), current);
    }
    async function reserve({ offer, self, control, current = () => true }) {
        const b = binding(offer, self), value = directFileResumeRequest(b.offer, control), prefix = await checkpoints.load({ offer, self, current });
        if (!b.recipient || !value || !prefix || prefix.complete || prefix.sessionId !== value.sessionId || prefix.bytes !== value.bytes || prefix.prefixDigest !== value.prefixDigest) throw Error('Reconnect prefix changed');
        return run('readwrite', (stores, done, fail) => read(stores, b, current, inventory => {
            try {
                if (inventory.ended) throw Error('Reconnect acceptance unavailable');
                const previous = inventory.latest;
                if (previous?.attempt >= DIRECT_RESUME_ATTEMPTS) throw Object.assign(Error('Reconnect limit reached'), { code: 'resume_limit' });
                if (value.attempt !== (previous?.attempt || 0) + 1 || value.sessionId !== inventory.accept.sessionId) throw Error('Reconnect attempt changed');
                const header = stores.checkpoints.get(b.transfer);
                header.onsuccess = () => {
                    try {
                        if (!current() || header.result?.sessionId !== value.sessionId || header.result.bytes !== prefix.bytes || header.result.chunks !== prefix.chunks || header.result.ended) throw Error('Reconnect checkpoint changed');
                        const text = saveControl(stores, b, value, inventory), row = { key: key(b.scope, b.offer.transferId, value.attempt),
                            transfer: b.transfer, attempt: value.attempt, requestText: text, responseText: null, used: false };
                        stores.reconnects.put(row); stores.checkpoints.put({ ...header.result, generation: { resumeEventId: value.eventId, ackEventId: null } }); done(row);
                    } catch (error) { fail(error); }
                };
            } catch (error) { fail(error); }
        }, fail), current);
    }
    async function acknowledge({ offer, self, request: value, ack, current = () => true }) {
        const b = binding(offer, self), pair = directFileResumeResponse(b.offer, value, ack);
        if (b.recipient || !pair || ack.kind === 'resume-accept' && !directFileResumePair(b.offer, value, ack)) throw Error('Invalid source reconnect');
        return run('readwrite', (stores, done, fail) => read(stores, b, current, inventory => {
            try {
                if (inventory.ended) throw Error('Reconnect acceptance unavailable');
                if (pair.request.sessionId !== inventory.accept.sessionId || !inventory.records.some(row => !row.own && row.text === encodeDirectFileControl(pair.request))) throw Error('Unauthenticated reconnect request');
                const previous = inventory.latest;
                if (previous && pair.request.attempt <= previous.attempt) {
                    if (pair.request.attempt === previous.attempt && previous.requestText !== encodeDirectFileControl(pair.request)) throw Error('Reconnect request conflict');
                    done({ fresh: false, row: previous }); return;
                }
                const text = saveControl(stores, b, pair.response, inventory), row = { key: key(b.scope, b.offer.transferId, pair.request.attempt),
                    transfer: b.transfer, attempt: pair.request.attempt, requestText: encodeDirectFileControl(pair.request), responseText: text, used: true };
                stores.reconnects.put(row); done({ fresh: true, row });
            } catch (error) { fail(error); }
        }, fail), current);
    }
    async function connect({ offer, self, request: value, ack, current = () => true }) {
        const b = binding(offer, self), pair = directFileResumeResponse(b.offer, value, ack), prefix = await checkpoints.load({ offer, self, current });
        if (!b.recipient || !pair || ack.kind === 'resume-accept' && !directFileResumePair(b.offer, value, ack) || !prefix || prefix.complete || prefix.bytes !== pair.request.bytes || prefix.prefixDigest !== pair.request.prefixDigest) throw Error('Reconnect prefix changed');
        return run('readwrite', (stores, done, fail) => read(stores, b, current, inventory => {
            try {
                if (inventory.ended) throw Error('Reconnect acceptance unavailable');
                const previous = inventory.latest;
                if (!previous || previous.requestText !== encodeDirectFileControl(pair.request) || pair.request.sessionId !== inventory.accept.sessionId
                    || !inventory.records.some(row => !row.own && row.text === encodeDirectFileControl(pair.response))) throw Error('Unauthenticated reconnect acknowledgement');
                if (previous.used) { if (previous.responseText !== encodeDirectFileControl(pair.response)) throw Error('Reconnect acknowledgement conflict'); done({ fresh: false, row: previous }); return; }
                const header = stores.checkpoints.get(b.transfer);
                header.onsuccess = () => {
                    try {
                        if (!current() || header.result?.sessionId !== pair.request.sessionId || header.result.bytes !== prefix.bytes || header.result.chunks !== prefix.chunks
                            || header.result.generation?.resumeEventId !== pair.request.eventId || header.result.generation.ackEventId !== null || header.result.ended) throw Error('Reconnect checkpoint changed');
                        const row = { ...previous, responseText: encodeDirectFileControl(pair.response), used: true }; stores.reconnects.put(row);
                        stores.checkpoints.put({ ...header.result, generation: { resumeEventId: pair.request.eventId, ackEventId: pair.response.kind === 'resume-accept' ? pair.response.eventId : null } }); done({ fresh: true, row, prefix: prefix.blob });
                    } catch (error) { fail(error); }
                };
            } catch (error) { fail(error); }
        }, fail), current);
    }
    return { inspect, request: reserve, acknowledge, connect };
}
