import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, it, expect } from 'vitest';
import { createDirectFileStore, DIRECT_INBOX_LIMIT, DIRECT_OUTBOX_LIMIT, DIRECT_SOURCE_LIMIT } from './direct-file-store.js';
import { DIRECT_FILE_DATABASE, DIRECT_FILE_DB_VERSION, DIRECT_SOURCE_REPORT_LIMIT } from './direct-file-db.js';
import { directFileScope, encodeDirectFileControl } from './direct-file-protocol.js';
import { resetLocalData } from './local-data.js';
import { createRoomMediaStore } from './room-media.js';
import { alice, bob, now, uuid, offer, control } from './scripts/direct-file-fixtures.mjs';
const scope = directFileScope(alice, bob), blob = () => new Blob(['direct bytes stay local']);

describe('local direct-file sources and metadata outbox', () => {
    it('atomically bounds source reports while leaving room for acceptance, cancellation and exact retry', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange }), value = await offer();
        const report = index => control(value, 'lease', { eventId: uuid(500 + index), available: true, leaseUntil: now + 60000 });
        for (let i = 0; i < DIRECT_SOURCE_REPORT_LIMIT - 1; i++) await store.putControl(scope, encodeDirectFileControl(report(i)));
        const results = await Promise.allSettled([16, 17].map(i => store.putControl(scope, encodeDirectFileControl(report(i)))));
        expect(results.filter(row => row.status === 'fulfilled')).toHaveLength(1);
        expect(results.find(row => row.status === 'rejected').reason.code).toBe('availability_limit');
        expect((await store.putControl(scope, encodeDirectFileControl(report(0)))).state).toBe('pending');
        await store.putControl(scope, encodeDirectFileControl(control(value, 'cancel', { eventId: uuid(800), reason: 'cancelled' })));
        expect(await store.outgoingTo(alice, bob.webId)).toHaveLength(DIRECT_SOURCE_REPORT_LIMIT + 1);
    });
    it('inventories one exact account/device/peer across peer-device rotations without reading another scope', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange }), value = await offer();
        const rotatedPeer = { ...bob, deviceId: alice.deviceId }, rotatedSelf = { ...alice, deviceId: bob.deviceId };
        const otherPeer = { ...bob, webId: 'https://pod.example/bobby/profile/card#me' };
        for (const [index, self, peer] of [[1, alice, bob], [2, alice, rotatedPeer], [3, rotatedSelf, bob], [4, bob, alice], [5, alice, otherPeer]]) {
            const changed = { ...value, eventId: uuid(900 + index), from: self, to: peer };
            await store.putControl(directFileScope(self, peer), encodeDirectFileControl(changed, { now }));
            await store.retainSource(directFileScope(self, peer), value.transferId, value.file, blob());
        }
        expect((await store.outgoingTo(alice, bob.webId)).map(item => item.id).sort()).toEqual([uuid(901), uuid(902)]);
        await expect(store.outgoingTo(alice, 'not-a-WebID')).rejects.toThrow();
        expect(await store.sourceUsage(alice, bob.webId)).toMatchObject({ count: 2, bytes: 2 * value.file.size, perScopeLimit: 10 });
        expect((await store.sourceUsage(alice, bob.webId)).scopes).toHaveLength(2);
        expect((await store.retainedTo(alice, bob.webId)).map(row => row.scope).sort()).toEqual([scope, directFileScope(alice, rotatedPeer)].sort());
        await expect(store.sourceUsage(alice, bob.webId, () => false)).rejects.toThrow();
    });
    it('admits source and immutable offer together and preserves submitted state on exact replay', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory() }), value = await offer(), text = encodeDirectFileControl(value, { now });
        await store.admitOffer(scope, text, blob()); expect(await store.source(scope, value.transferId)).not.toBe(null);
        expect((await store.control(scope, value.eventId)).text).toBe(text); await store.submitted(scope, value.eventId);
        expect((await store.admitOffer(scope, text, blob())).state).toBe('submitted');
        await expect(store.admitOffer(scope, encodeDirectFileControl({ ...value, eventId: uuid(77) }, { now }), blob())).rejects.toThrow('offer already');
        expect(await (await store.source(scope, value.transferId)).blob.text()).toBe('direct bytes stay local');
    });
    it('does not leak source slots when metadata admission is full', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange }), value = await offer();
        for (let i = 0; i < DIRECT_OUTBOX_LIMIT; i++) await store.putControl(scope, encodeDirectFileControl({ ...value, transferId: uuid(20000 + i), eventId: uuid(10000 + i) }, { now }));
        await expect(store.admitOffer(scope, encodeDirectFileControl(value, { now }), blob())).rejects.toMatchObject({ code: 'control_full' });
        expect(await store.source(scope, value.transferId)).toBe(null); expect((await store.sourceUsage(alice, bob.webId)).count).toBe(0);
    });
    it('atomically reserves the last cache slot without leaving a losing offer', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory(), keyRange: IDBKeyRange }), value = await offer();
        for (let i = 0; i < DIRECT_SOURCE_LIMIT - 1; i++) await store.retainSource(scope, uuid(1000 + i), value.file, blob());
        const offers = [1, 2].map(i => ({ ...value, transferId: uuid(2000 + i), eventId: uuid(3000 + i) }));
        const results = await Promise.allSettled(offers.map(value => store.admitOffer(scope, encodeDirectFileControl(value, { now }), blob())));
        expect(results.filter(row => row.status === 'fulfilled')).toHaveLength(1);
        for (let i = 0; i < results.length; i++) {
            expect(!!await store.source(scope, offers[i].transferId)).toBe(results[i].status === 'fulfilled');
            expect(!!await store.control(scope, offers[i].eventId)).toBe(results[i].status === 'fulfilled');
        }
        expect((await store.sourceUsage(alice, bob.webId)).count).toBe(10);
    });
    it('repairs corrupt retained bytes with an exact source without changing immutable metadata', async () => {
        const dbApi = new IDBFactory(), store = createDirectFileStore({ dbApi }), value = await offer();
        await store.retainSource(scope, value.transferId, value.file, blob());
        const db = await new Promise(resolve => { const req = dbApi.open(DIRECT_FILE_DATABASE, DIRECT_FILE_DB_VERSION); req.onsuccess = () => resolve(req.result); });
        await new Promise(resolve => {
            const tx = db.transaction('sources', 'readwrite');
            tx.objectStore('sources').put({ key: JSON.stringify([scope, value.transferId]), scope, id: value.transferId, file: value.file, blob: new Blob(['wrong']) });
            tx.oncomplete = resolve;
        }); db.close();
        await store.retainSource(scope, value.transferId, value.file, blob());
        expect(await (await store.source(scope, value.transferId)).blob.text()).toBe('direct bytes stay local');
        expect((await store.source(scope, value.transferId)).file).toEqual(value.file);
    });
    it('removes only an explicitly selected source while retaining its exact control intent', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory() }), value = await offer();
        await store.retainSource(scope, value.transferId, value.file, blob());
        await store.putControl(scope, encodeDirectFileControl(value, { now }));
        await expect(store.removeSource(scope, value.transferId, () => false)).rejects.toThrow();
        expect(await store.source(scope, value.transferId)).not.toBe(null);
        expect(await store.removeSource(scope, value.transferId)).toBe(true);
        expect(await store.source(scope, value.transferId)).toBe(null); expect((await store.control(scope, value.eventId)).state).toBe('pending');
    });
    it('upgrades version 1 without losing retained bytes or prepared controls', async () => {
        const dbApi = new IDBFactory(), value = await offer(), text = encodeDirectFileControl(value, { now });
        const db = await new Promise(resolve => {
            const request = dbApi.open('proxion-direct-files-v1', 1);
            request.onupgradeneeded = () => { for (const name of ['sources', 'controls']) request.result.createObjectStore(name, { keyPath: 'key' }).createIndex('scope', 'scope'); };
            request.onsuccess = () => resolve(request.result);
        });
        await new Promise(resolve => {
            const tx = db.transaction(['sources', 'controls'], 'readwrite');
            tx.objectStore('sources').put({ key: JSON.stringify([scope, value.transferId]), scope, id: value.transferId, file: value.file, blob: blob() });
            tx.objectStore('controls').put({ key: JSON.stringify([scope, value.eventId]), scope, id: value.eventId, text, state: 'pending' });
            tx.oncomplete = resolve;
        }); db.close();
        const store = createDirectFileStore({ dbApi });
        expect(await (await store.source(scope, value.transferId)).blob.text()).toBe('direct bytes stay local');
        expect((await store.control(scope, value.eventId)).text).toBe(text);
        await store.receiveControl(text, { self: bob, authenticatedFrom: alice, receiveId: 'a'.repeat(64) });
        expect(await store.incoming(bob)).toHaveLength(1);
    });
    it('bounds incoming controls atomically per owner and preserves pending work at capacity', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory() }), value = await offer();
        const packet = { self: bob, authenticatedFrom: alice, receiveId: 'a'.repeat(64) };
        for (let index = 0; index < DIRECT_INBOX_LIMIT - 1; index++)
            await store.receiveControl(encodeDirectFileControl({ ...value, eventId: uuid(1000 + index), transferId: uuid(3000 + index) }, { now }), packet);
        const results = await Promise.allSettled([1, 2].map(index => store.receiveControl(encodeDirectFileControl({ ...value, eventId: uuid(2000 + index), transferId: uuid(4000 + index) }, { now }), packet)));
        expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
        expect(await store.incoming(bob)).toHaveLength(DIRECT_INBOX_LIMIT);
        expect((await store.incoming(bob)).every(row => row.state === 'pending')).toBe(true);
        expect(await store.incoming(alice)).toEqual([]);
    });
    it('keeps readiness distinct from inbox persistence and does not revive applied records', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory() }), value = await offer(), text = encodeDirectFileControl(value, { now });
        const row = await store.receiveControl(text, { self: bob, authenticatedFrom: alice, receiveId: 'a'.repeat(64) });
        await expect(store.applied(row.scope, row.id)).rejects.toThrow('unfinished');
        await store.ready(row.scope, row.id); await store.applied(row.scope, row.id); await store.ready(row.scope, row.id);
        await store.receiveControl(text, { self: bob, authenticatedFrom: alice, receiveId: 'a'.repeat(64) });
        expect((await store.incoming(bob))[0].state).toBe('applied');
    });
    it('atomically preserves the first incoming offer identity for a transfer', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory() }), value = await offer();
        const results = await Promise.allSettled([value, { ...value, eventId: uuid(999) }].map(control => store.receiveControl(
            encodeDirectFileControl(control, { now }), { self: bob, authenticatedFrom: alice, receiveId: 'a'.repeat(64) })));
        expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
        expect(await store.incoming(bob)).toHaveLength(1);
    });
    it('reset repairs an existing empty owned database so the real schema can initialize', async () => {
        const dbApi = new IDBFactory();
        const db = await new Promise(resolve => { const request = dbApi.open('proxion-direct-files-v1', 1); request.onsuccess = () => resolve(request.result); });
        db.close();
        const empty = { length: 0, key: () => null };
        expect(await resetLocalData({ local: empty, session: empty, databases: dbApi })).toBe(true);
        const store = createDirectFileStore({ dbApi }), value = await offer();
        await store.retainSource(scope, value.transferId, value.file, blob());
        expect(await store.source(scope, value.transferId)).not.toBe(null);
    });
    it('reset without enumeration does not create empty databases that poison subsequent source or draft initialization', async () => {
        const dbApi = new IDBFactory(), unavailableEnumeration = { open: dbApi.open.bind(dbApi) };
        const empty = { length: 0, key: () => null };
        expect(await resetLocalData({ local: empty, session: empty, databases: unavailableEnumeration })).toBe(false);
        const store = createDirectFileStore({ dbApi }), value = await offer();
        await store.retainSource(scope, value.transferId, value.file, blob());
        expect(await (await store.source(scope, value.transferId)).blob.text()).toBe('direct bytes stay local');
        const drafts = createRoomMediaStore(dbApi);
        await drafts.put({ key: 'draft', actor: alice.webId, blob: blob() });
        expect(await drafts.list(alice.webId)).toHaveLength(1);
    });
    it('full reset clears direct sources, controls and old media drafts while preserving another app', async () => {
        const dbApi = new IDBFactory(), store = createDirectFileStore({ dbApi }), value = await offer();
        await store.retainSource(scope, value.transferId, value.file, blob());
        await store.putControl(scope, encodeDirectFileControl(value, { now }));
        async function row(database, write = false) {
            const db = await new Promise((resolve, reject) => {
                const request = dbApi.open(database, 1); request.onupgradeneeded = () => request.result.createObjectStore('rows');
                request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
            });
            try { return await new Promise((resolve, reject) => {
                const tx = db.transaction('rows', write ? 'readwrite' : 'readonly');
                const request = write ? tx.objectStore('rows').put('retained private file', 'row') : tx.objectStore('rows').get('row');
                let result; request.onsuccess = () => { result = request.result; };
                tx.oncomplete = () => resolve(result); tx.onerror = () => reject(tx.error);
            }); } finally { db.close(); }
        }
        for (const database of ['proxion-room-media-v1', 'proxion-dm-media-v1', 'other-app']) await row(database, true);
        const empty = { length: 0, key: () => null };
        expect(await resetLocalData({ local: empty, session: empty, databases: dbApi })).toBe(true);
        expect(await store.source(scope, value.transferId)).toBe(null); expect(await store.control(scope, value.eventId)).toBe(null);
        expect(await row('proxion-room-media-v1')).toBe(undefined); expect(await row('proxion-dm-media-v1')).toBe(undefined);
        expect(await row('other-app')).toBe('retained private file');
    });
    it('retains and reloads exact bytes independently from canonical control metadata', async () => {
        const dbApi = new IDBFactory(), store = createDirectFileStore({ dbApi }), value = await offer();
        await store.retainSource(scope, value.transferId, value.file, blob());
        const text = encodeDirectFileControl(value, { now }); await store.putControl(scope, text);
        const restored = createDirectFileStore({ dbApi });
        expect(await (await restored.source(scope, value.transferId)).blob.text()).toBe('direct bytes stay local');
        const row = await restored.control(scope, value.eventId);
        expect(row).toMatchObject({ text, state: 'pending' }); expect(JSON.stringify(row)).not.toContain('direct bytes stay local');
        expect(row).not.toHaveProperty('blob');
    });
    it('rejects a same-size substituted source and changed manifest identity', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory() }), value = await offer();
        await expect(store.retainSource(scope, value.transferId, value.file, new Blob(['x'.repeat(value.file.size)]))).rejects.toThrow('changed');
        expect(await store.source(scope, value.transferId)).toBe(null);
        await store.retainSource(scope, value.transferId, value.file, blob());
        await expect(store.retainSource(scope, value.transferId, { ...value.file, name: 'renamed.txt' }, blob())).rejects.toThrow('identity');
        expect((await store.source(scope, value.transferId)).file.name).toBe('note.txt');
    });
    it('isolates accounts, devices and conversations and stops changed-context operations', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory() }), value = await offer();
        await store.retainSource(scope, value.transferId, value.file, blob());
        expect(await store.source(directFileScope(bob, alice), value.transferId)).toBe(null);
        await expect(store.putControl(scope, encodeDirectFileControl(value, { now }), () => false)).rejects.toThrow();
        expect(await store.control(scope, value.eventId)).toBe(null);
    });
    it('preserves the original event body when an ID is reused', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory() }), value = await offer();
        const text = encodeDirectFileControl(value, { now }); await store.putControl(scope, text);
        await expect(store.putControl(scope, encodeDirectFileControl({ ...value, file: { ...value.file, name: 'other.txt' } }, { now }))).rejects.toThrow('identity');
        expect((await store.control(scope, value.eventId)).text).toBe(text);
    });
    it('atomically binds one immutable offer event to each retained transfer', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory() }), value = await offer();
        const results = await Promise.allSettled([value, { ...value, eventId: uuid(90) }].map(event => store.putControl(scope, encodeDirectFileControl(event, { now }))));
        expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
        expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    });
    it('does not let submitted metadata become a file-delivery receipt', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory() }), value = await offer();
        await store.putControl(scope, encodeDirectFileControl(value, { now }));
        await store.submitted(scope, value.eventId);
        const row = await store.control(scope, value.eventId);
        expect(row.state).toBe('submitted'); expect(row).not.toHaveProperty('delivered'); expect(row).not.toHaveProperty('received');
    });
    it('atomically bounds concurrent source retention without evicting accepted sources', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory() }), value = await offer();
        const results = await Promise.allSettled(Array.from({ length: 11 }, (_, index) => store.retainSource(scope, uuid(20 + index), value.file, blob())));
        expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(10);
        expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
        for (let index = 0; index < results.length; index++) if (results[index].status === 'fulfilled') expect(await store.source(scope, uuid(20 + index))).not.toBe(null);
    });
    it('bounds metadata admission without evicting older pending controls', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory() }), value = await offer();
        const results = await Promise.allSettled(Array.from({ length: 129 }, (_, index) => store.putControl(scope,
            encodeDirectFileControl({ ...value, eventId: uuid(index + 100), transferId: uuid(index + 1000) }, { now }))));
        expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(128);
        expect(await store.control(scope, uuid(100))).not.toBe(null);
    });
    it('does not overwrite submitted state on an idempotent retry', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory() }), value = await offer(), text = encodeDirectFileControl(value, { now });
        await store.putControl(scope, text); await store.submitted(scope, value.eventId);
        expect((await store.putControl(scope, text)).state).toBe('submitted');
    });
    it('rejects wrong-scope, binary, malformed and unversioned control input', async () => {
        const store = createDirectFileStore({ dbApi: new IDBFactory() }), value = await offer();
        await expect(store.putControl(directFileScope(bob, alice), encodeDirectFileControl(value, { now }))).rejects.toThrow();
        await expect(store.putControl(scope, new Blob(['bytes']))).rejects.toThrow();
        await expect(store.source(scope, '../elsewhere')).rejects.toThrow();
        await expect(store.putControl(scope, '[proxion-attachment:v1]{}')).rejects.toThrow();
    });
    it('closes a blocked database when its delayed open eventually succeeds', async () => {
        let request;
        const dbApi = { open: () => request = {} }, store = createDirectFileStore({ dbApi });
        const pending = store.source(scope, uuid(1)); request.onblocked();
        await expect(pending).rejects.toThrow('blocked');
        let closed = false; request.result = { close: () => { closed = true; } }; request.onsuccess();
        expect(closed).toBe(true);
    });
});
