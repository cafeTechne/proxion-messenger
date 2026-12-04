import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createDirectFileStore } from '../direct-file-store.js';
import { directFileScope, encodeDirectFileControl } from '../direct-file-protocol.js';
import { directFileDigest } from '../direct-file-frames.js';
import { alice, bob, now, uuid, offer, control } from './direct-file-fixtures.mjs';

export async function repairFixture({ size = 22 } = {}) {
    const bytes = new Uint8Array(size).fill(120), blob = new Blob([bytes], { type: 'text/plain' });
    const base = await offer(), value = { ...base, file: { ...base.file, size, digest: await directFileDigest(bytes) } };
    const accept = control(value, 'accept', { eventId: uuid(4), sessionId: uuid(5) });
    const receipt = control(value, 'receipt', { eventId: uuid(6), sessionId: accept.sessionId, status: 'committed', digest: value.file.digest, size });
    const databases = [new IDBFactory(), new IDBFactory()];
    const stores = databases.map(dbApi => createDirectFileStore({ dbApi, keyRange: IDBKeyRange }));
    async function retain(index, event, state = 'applied') {
        const self = index === 0 ? alice : bob, own = event.from.webId === self.webId;
        const scope = directFileScope(self, own ? event.to : event.from), text = encodeDirectFileControl(event, { allowExpired: true });
        if (own) { await stores[index].putControl(scope, text); if (state !== 'pending') await stores[index].submitted(scope, event.eventId); }
        else {
            await stores[index].receiveControl(text, { self, authenticatedFrom: event.from, receiveId: 'a'.repeat(64), allowExpired: true });
            if (state !== 'pending') await stores[index].ready(scope, event.eventId);
            if (state === 'applied') await stores[index].applied(scope, event.eventId);
        }
    }
    for (const event of [value, accept, receipt]) for (const index of [0, 1]) await retain(index, event);
    const request = async (attempt = 1, over = {}) => ({ v: 3, kind: 'repair-request', eventId: uuid(100 + attempt), transferId: uuid(100 + attempt),
        originalTransferId: value.transferId, offerEventId: value.eventId, receiptEventId: receipt.eventId, conversationId: value.conversationId,
        from: alice, to: bob, createdAt: now, expiresAt: now + 120000, attempt, bytes: 0, prefixDigest: await directFileDigest(new ArrayBuffer(0)), ...over });
    const grant = (requestValue, over = {}) => ({ v: 3, kind: 'repair-grant', eventId: uuid(200 + requestValue.attempt), transferId: requestValue.transferId,
        originalTransferId: value.transferId, offerEventId: value.eventId, receiptEventId: receipt.eventId, conversationId: value.conversationId,
        from: bob, to: alice, createdAt: requestValue.createdAt, expiresAt: requestValue.expiresAt, bytes: requestValue.bytes, prefixDigest: requestValue.prefixDigest, ...over });
    const args = index => ({ offer: value, self: index === 0 ? alice : bob });
    async function exchange(requestValue = null) {
        requestValue ||= await request();
        await stores[0].repairs.request({ ...args(0), control: requestValue }); await retain(0, requestValue); await retain(1, requestValue);
        await stores[1].repairs.receiveRequest({ ...args(1), control: requestValue });
        const permission = grant(requestValue); await stores[1].repairs.respond({ ...args(1), request: requestValue, control: permission });
        await retain(1, permission); await retain(0, permission);
        for (const index of [0, 1]) await stores[index].repairs.consume({ ...args(index), request: requestValue, grant: permission });
        return { request: requestValue, grant: permission };
    }
    return { value, accept, receipt, blob, bytes, stores, databases, retain, request, grant, args, exchange };
}
