import { describe, expect, it } from 'vitest';
import { createOpfsStreamHost, createOpfsStreamSink, inPlaceStreamSupported, listStreamFiles, sweepOrphanStreamFiles, streamStorageUsage, streamFileTransferId } from './opfs-stream-sink.js';
import { createDiskStreamSink } from './direct-file-stream.js';

// Models FileSystemSyncAccessHandle: writes land in the file immediately, and
// only one handle may be open per file.
function fakeRoot() {
    const files = new Map(), locked = new Set(), log = [];
    const root = {
        files, log,
        async getFileHandle(name, { create } = {}) {
            if (!files.has(name)) { if (!create) throw Object.assign(Error('missing'), { name: 'NotFoundError' }); files.set(name, new Uint8Array(0)); }
            return {
                async createSyncAccessHandle() {
                    if (locked.has(name)) throw Object.assign(Error('locked'), { name: 'NoModificationAllowedError' });
                    locked.add(name);
                    return {
                        getSize: () => files.get(name).length,
                        read(out, { at }) { const src = files.get(name).subarray(at, at + out.length); out.set(src); return src.length; },
                        write(bytes, { at }) {
                            const cur = files.get(name), next = new Uint8Array(Math.max(cur.length, at + bytes.length));
                            next.set(cur); next.set(bytes, at); files.set(name, next); return bytes.length;
                        },
                        truncate(size) { files.set(name, files.get(name).slice(0, size)); },
                        flush() { log.push(`flush ${name}`); },
                        close() { locked.delete(name); log.push(`close ${name}`); },
                    };
                },
            };
        },
        async removeEntry(name) { if (!files.delete(name)) throw Object.assign(Error('missing'), { name: 'NotFoundError' }); },
        async *entries() {
            for (const name of [...files.keys()]) yield [name, { kind: 'file', getFile: async () => new Blob([files.get(name)]) }];
            yield ['folder', { kind: 'directory' }];
        },
        lock(name) { locked.add(name); },
    };
    return root;
}

const sinkOn = (root, opts = {}) => {
    const host = createOpfsStreamHost({ getRoot: async () => root });
    return createOpfsStreamSink({ fileName: 'tx-a.zip', expectedSize: 6, call: host, ...opts });
};

describe('R566 in-place OPFS stream sink', () => {
    it('writes blocks in place so they survive without close', async () => {
        const root = fakeRoot();
        const sink = await sinkOn(root);
        const block = new Uint8Array([1, 2, 3]);
        await sink.write(0, block);
        expect(block.byteLength).toBe(3); // caller's block is not detached
        expect([...root.files.get('tx-a.zip')]).toEqual([1, 2, 3]);
        expect(root.log).toContain('flush tx-a.zip');
        const reader = await sink.committed();
        expect(reader.size).toBe(3);
        expect([...await reader.readSlice(1, 2)]).toEqual([2, 3]);
        expect([...await reader.readSlice(2, 5)]).toEqual([3]);
    });

    it('reopens a suspended file for resume and truncates stale tails on close', async () => {
        const root = fakeRoot();
        root.files.set('tx-a.zip', new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]));
        const first = await sinkOn(root);
        await first.write(0, new Uint8Array([1, 2, 3]));
        await expect(sinkOn(root)).rejects.toMatchObject({ code: 'stream_in_use' }); // one handle per file: another tab holds it
        await first.suspend();
        await expect(first.write(3, new Uint8Array([4]))).rejects.toThrow();
        const second = await sinkOn(root);
        await second.write(3, new Uint8Array([4, 5, 6]));
        await second.close();
        expect([...root.files.get('tx-a.zip')]).toEqual([1, 2, 3, 4, 5, 6]);
    });

    it('removes the partial file on abort and rejects bad requests', async () => {
        const root = fakeRoot();
        const sink = await sinkOn(root);
        await sink.write(0, new Uint8Array([1]));
        await sink.abort();
        expect(root.files.has('tx-a.zip')).toBe(false);
        await sink.abort();
        const host = createOpfsStreamHost({ getRoot: async () => root });
        await expect(host({ op: 'open', name: '../x' })).rejects.toThrow();
        await expect(host({ op: 'read', name: 'nope', offset: 0, length: 1 })).rejects.toThrow();
        await expect(host({ op: 'drop', name: 'x' })).rejects.toThrow();
        await expect(createOpfsStreamSink({ fileName: 'a/b', expectedSize: 1, call: host })).rejects.toMatchObject({ code: 'stream_sink_unavailable' });
    });

    it('is selected for default OPFS targets and falls back to a writable', async () => {
        expect(inPlaceStreamSupported({})).toBe(false);
        expect(inPlaceStreamSupported({ Worker() {}, navigator: { storage: { getDirectory() {} } } })).toBe(true);
        expect(inPlaceStreamSupported({ Worker() {}, navigator: {} })).toBe(false);
        let writableOpened = false;
        const storage = {
            estimate: async () => ({ quota: 1e12, usage: 0 }),
            getDirectory: async () => ({ async getFileHandle() { return { async createWritable() { writableOpened = true; return { async close() {} }; } }; } }),
        };
        // inPlace requested but no worker in this environment: falls back.
        const sink = await createDiskStreamSink({ fileName: 'x.bin', expectedSize: 10, storage, inPlace: true });
        expect(writableOpened).toBe(true);
        expect(sink.inPlace).toBeUndefined();
    });

    it('sweeps only idle stream files that no cursor row knows about', async () => {
        const root = fakeRoot();
        const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
        root.files.set(`${id(1)}-kept.zip`, new Uint8Array(10));
        root.files.set(`${id(2)}-orphan.zip`, new Uint8Array(20));
        root.files.set(`${id(3)}-writing.zip`, new Uint8Array(30));
        root.files.set('notes.txt', new Uint8Array(40));
        root.lock(`${id(3)}-writing.zip`); // another tab holds it
        const call = createOpfsStreamHost({ getRoot: async () => root });
        expect(streamFileTransferId(`${id(1).toUpperCase()}-x`)).toBe(id(1));
        expect(streamFileTransferId('notes.txt')).toBeNull();
        expect((await listStreamFiles({ call })).map(f => f.name).sort()).toEqual([`${id(1)}-kept.zip`, `${id(2)}-orphan.zip`, `${id(3)}-writing.zip`]);
        expect(await streamStorageUsage({ call })).toEqual({ count: 3, bytes: 60 });
        const result = await sweepOrphanStreamFiles({ call, knownTransferIds: async () => new Set([id(1)]) });
        expect(result.removed).toEqual([`${id(2)}-orphan.zip`]);
        expect([...root.files.keys()].sort()).toEqual([`${id(1)}-kept.zip`, `${id(3)}-writing.zip`, 'notes.txt']);
        const empty = createOpfsStreamHost({ getRoot: async () => fakeRoot() });
        expect(await sweepOrphanStreamFiles({ call: empty, knownTransferIds: async () => { throw Error('not needed when OPFS holds no stream files'); } })).toEqual({ removed: [] });
    });
});

describe('neutral stream file names', () => {
    const offer = { transferId: '12345678-1234-4234-8234-123456789abc', file: { name: 'tax return 2026.pdf' } };
    function root(names, { canMove = true } = {}) {
        const files = new Map(names.map(name => [name, {}]));
        return {
            files,
            async getFileHandle(name) {
                if (!files.has(name)) throw Object.assign(Error('missing'), { name: 'NotFoundError' });
                return { kind: 'file', ...(canMove ? { move: async to => { files.set(to, files.get(name)); files.delete(name); } } : {}) };
            },
            async removeEntry(name) { if (!files.delete(name)) throw Object.assign(Error('missing'), { name: 'NotFoundError' }); },
            async *entries() { for (const name of [...files.keys()]) yield [name, { kind: 'file' }]; },
        };
    }
    it('names new files by transfer id and renames old ones in place', async () => {
        const { resolveStreamFileName, streamFileTransferId } = await import('./opfs-stream-sink.js');
        const fresh = root([]);
        expect(await resolveStreamFileName(offer, { getRoot: async () => fresh })).toBe(offer.transferId);
        const old = root([`${offer.transferId}-tax return 2026.pdf`]);
        expect(await resolveStreamFileName(offer, { getRoot: async () => old })).toBe(offer.transferId);
        expect([...old.files.keys()]).toEqual([offer.transferId]);
        const stuck = root([`${offer.transferId}-tax return 2026.pdf`], { canMove: false });
        expect(await resolveStreamFileName(offer, { getRoot: async () => stuck })).toBe(`${offer.transferId}-tax return 2026.pdf`);
        expect(streamFileTransferId(offer.transferId)).toBe(offer.transferId);
        expect(streamFileTransferId(`${offer.transferId}-x.zip`)).toBe(offer.transferId);
        expect(streamFileTransferId('notes.txt')).toBeNull();
    });
    it('removes either form, and a reset wipes only stream files', async () => {
        const { removeStreamFile, removeAllStreamFiles } = await import('./opfs-stream-sink.js');
        const dir = root([offer.transferId, `${offer.transferId}-tax return 2026.pdf`, 'other-app-data.bin']);
        await removeStreamFile(offer, { getRoot: async () => dir });
        expect([...dir.files.keys()]).toEqual(['other-app-data.bin']);
        const many = root(['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb-holiday.jpg', 'other-app-data.bin']);
        expect(await removeAllStreamFiles({ getRoot: async () => many })).toBe(true);
        expect([...many.files.keys()]).toEqual(['other-app-data.bin']);
    });
});
