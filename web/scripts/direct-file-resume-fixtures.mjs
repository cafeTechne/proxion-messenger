import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createDirectFileStore } from '../direct-file-store.js';
import { directFileScope, encodeDirectFileControl } from '../direct-file-protocol.js';
import { DIRECT_CHUNK_BYTES, encodeDirectFileChunk, directFileDigest } from '../direct-file-frames.js';
import { alice, bob, now, uuid, offer, control } from './direct-file-fixtures.mjs';
export async function inbox(store, self, value, ready = true) {
    const row = await store.receiveControl(encodeDirectFileControl(value, { now }), { self, authenticatedFrom: value.from, receiveId: 'a'.repeat(64) });
    if (ready) { await store.ready(row.scope, row.id); await store.applied(row.scope, row.id); } return row;
}
export async function resumeFixture({ chunks = 1, size = 2 * DIRECT_CHUNK_BYTES + 5 } = {}) {
    const sourceDb = new IDBFactory(), recipientDb = new IDBFactory(), source = createDirectFileStore({ dbApi: sourceDb, keyRange: IDBKeyRange }), recipient = createDirectFileStore({ dbApi: recipientDb, keyRange: IDBKeyRange });
    const bytes = new Uint8Array(size).fill(97), blob = new Blob([bytes], { type: 'text/plain' }), value = await offer();
    value.file = { ...value.file, size, digest: await directFileDigest(bytes) };
    const accept = control(value, 'accept', { sessionId: uuid(44) });
    const sourceScope = directFileScope(alice, bob), recipientScope = directFileScope(bob, alice);
    await source.admitOffer(sourceScope, encodeDirectFileControl(value, { now }), blob); await source.submitted(sourceScope, value.eventId);
    await inbox(recipient, bob, value); await recipient.checkpoints.begin({ offer: value, self: bob, accept }); await recipient.submitted(recipientScope, accept.eventId);
    await inbox(source, alice, accept);
    for (let index = 0; index < chunks && index * DIRECT_CHUNK_BYTES < size; index++) await recipient.checkpoints.append({ offer: value, self: bob, sessionId: accept.sessionId,
        frame: encodeDirectFileChunk(index, bytes.subarray(index * DIRECT_CHUNK_BYTES, Math.min(size, (index + 1) * DIRECT_CHUNK_BYTES))) });
    const base = { offer: value, self: bob }, sourceBase = { offer: value, self: alice };
    async function request(attempt = 1, over = {}) {
        const prefix = await recipient.checkpoints.load(base);
        return control(value, 'resume', { v: 2, from: bob, to: alice, eventId: uuid(1000 + attempt), sessionId: accept.sessionId,
            attempt, bytes: prefix.bytes, prefixDigest: prefix.prefixDigest, expiresAt: now + 120000, ...over });
    }
    function response(req, over = {}) {
        return control(value, over.reason ? 'resume-refuse' : 'resume-accept', { v: 2, from: alice, to: bob, eventId: uuid(2000 + req.attempt),
            sessionId: req.sessionId, attempt: req.attempt, resumeEventId: req.eventId, expiresAt: req.expiresAt,
            ...(over.reason ? {} : { bytes: req.bytes, prefixDigest: req.prefixDigest }), ...over });
    }
    async function reserve(req = null) { req ||= await request(); await recipient.reconnects.request({ ...base, control: req }); await inbox(source, alice, req); return req; }
    async function connect(req) {
        const ack = response(req); await source.reconnects.acknowledge({ ...sourceBase, request: req, ack }); await inbox(recipient, bob, ack);
        await recipient.reconnects.connect({ ...base, request: req, ack }); return ack;
    }
    return { sourceDb, recipientDb, source, recipient, sourceScope, recipientScope, base, sourceBase, bytes, blob, value, accept, request, response, reserve, connect };
}
