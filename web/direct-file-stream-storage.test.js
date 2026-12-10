import { describe, expect, it, vi } from 'vitest';
import {
    createStorageReservations, checkStreamStorageHeadroom, createDiskStreamSink, requestStreamStoragePersistence,
    streamStoragePersisted, streamStoragePersistedNow, checkStoredStreamFile, resetStreamStoragePersistence,
} from './direct-file-stream.js';
import { createOpfsStreamSink } from './opfs-stream-sink.js';
import { saveFileCopy } from './direct-file-panel.js';

const MiB = 1024 * 1024;
const storageWith = (free, extra = {}) => ({
    estimate: async () => ({ quota: free, usage: 0 }),
    persisted: async () => true,
    persist: async () => true,
    ...extra,
});
const fakeSink = () => ({ write: vi.fn(async () => {}), close: vi.fn(async () => {}), abort: vi.fn(async () => {}), suspend: vi.fn(async () => {}) });

describe('stream storage reservations', () => {
    it('counts bytes until each reservation is released once', () => {
        const ledger = createStorageReservations();
        const a = ledger.reserve(10), b = ledger.reserve(5);
        expect(ledger.total()).toBe(15);
        a(); a();
        expect(ledger.total()).toBe(5);
        b();
        expect(ledger.total()).toBe(0);
    });

    it('subtracts reserved bytes from headroom', async () => {
        const storage = storageWith(200 * MiB);
        expect((await checkStreamStorageHeadroom(100 * MiB, { storage })).ok).toBe(true);
        expect(await checkStreamStorageHeadroom(100 * MiB, { storage, reserved: 50 * MiB }))
            .toMatchObject({ ok: false, reason: 'storage_quota_exceeded' });
    });

    it('refuses a second download that only fits if the first did not exist, until the first ends', async () => {
        const reservations = createStorageReservations();
        const storage = storageWith(200 * MiB);
        const open = (expectedSize) => createDiskStreamSink({ fileName: 'x', expectedSize, storage, inPlace: true, reservations, openInPlace: async () => fakeSink() });
        const first = await open(100 * MiB);
        await expect(open(100 * MiB)).rejects.toMatchObject({ code: 'storage_quota_exceeded' });
        expect(reservations.total()).toBe(100 * MiB);
        await first.suspend();
        expect(reservations.total()).toBe(0);
        const second = await open(100 * MiB);
        await second.abort();
        const third = await open(100 * MiB);
        await third.close();
        expect(reservations.total()).toBe(0);
    });

    it('reserves only what is left to download on resume', async () => {
        const reservations = createStorageReservations();
        await createDiskStreamSink({ fileName: 'x', expectedSize: 100 * MiB, startOffset: 60 * MiB, storage: storageWith(1024 * MiB), inPlace: true, reservations, openInPlace: async () => fakeSink() });
        expect(reservations.total()).toBe(40 * MiB);
    });
});

describe('stream files open in another tab', () => {
    it('reports stream_in_use instead of falling back to a writable', async () => {
        const reservations = createStorageReservations();
        const getDirectory = vi.fn();
        const storage = storageWith(1024 * MiB, { getDirectory });
        const inUse = Object.assign(Error('in use'), { code: 'stream_in_use' });
        await expect(createDiskStreamSink({ fileName: 'x', expectedSize: MiB, storage, inPlace: true, reservations, openInPlace: async () => { throw inUse; } }))
            .rejects.toMatchObject({ code: 'stream_in_use' });
        expect(getDirectory).not.toHaveBeenCalled();
        expect(reservations.total()).toBe(0);
    });

    it('maps the worker lock error to stream_in_use and other failures to unavailable', async () => {
        const lock = Object.assign(Error('locked'), { name: 'NoModificationAllowedError' });
        await expect(createOpfsStreamSink({ fileName: 'a-b', expectedSize: 1, call: async () => { throw lock; } }))
            .rejects.toMatchObject({ code: 'stream_in_use' });
        await expect(createOpfsStreamSink({ fileName: 'a-b', expectedSize: 1, call: async () => { throw Error('no worker'); } }))
            .rejects.toMatchObject({ code: 'stream_sink_unavailable' });
    });

    it('still falls back to a writable when in-place writes are unsupported', async () => {
        const writable = { seek: vi.fn(), write: vi.fn(), close: vi.fn(), abort: vi.fn() };
        const handle = { createWritable: vi.fn(async () => writable) };
        const dir = { getFileHandle: vi.fn(async () => handle) };
        const sink = await createDiskStreamSink({ fileName: 'x', expectedSize: MiB, storage: storageWith(1024 * MiB, { getDirectory: async () => dir }), inPlace: true,
            reservations: createStorageReservations(), openInPlace: async () => { throw Object.assign(Error('no'), { code: 'stream_sink_unavailable' }); } });
        expect(sink.isOpfs).toBe(true);
        expect(dir.getFileHandle).toHaveBeenCalledWith('x', { create: true });
    });
});

describe('storage persistence', () => {
    it('asks once per session and records the answer', async () => {
        const persist = vi.fn(async () => false);
        const storage = { persisted: async () => false, persist };
        expect(await requestStreamStoragePersistence({ storage, reset: true })).toBe(false);
        expect(await requestStreamStoragePersistence({ storage })).toBe(false);
        expect(persist).toHaveBeenCalledTimes(1);
        expect(streamStoragePersisted()).toBe(false);
        expect(await streamStoragePersistedNow({ storage })).toBe(false);
    });

    it('does not ask again when storage is already persistent', async () => {
        const persist = vi.fn(async () => true);
        expect(await requestStreamStoragePersistence({ storage: { persisted: async () => true, persist }, reset: true })).toBe(true);
        expect(persist).not.toHaveBeenCalled();
    });

    it('treats a throwing or missing API as unknown, never as a refusal', async () => {
        expect(await requestStreamStoragePersistence({ storage: { persisted: async () => false, persist: async () => { throw Error('x'); } }, reset: true })).toBeNull();
        expect(streamStoragePersisted()).toBeNull();
        expect(await requestStreamStoragePersistence({ storage: {}, reset: true })).toBeNull();
        expect(await streamStoragePersistedNow({ storage: { persisted: async () => true } })).toBe(true);
        await requestStreamStoragePersistence({ storage: {}, reset: true });
    });

    it('opens a download while the persistence prompt is still unanswered', async () => {
        resetStreamStoragePersistence();
        const persist = vi.fn(() => new Promise(() => {})); // Firefox waits for the user to answer
        const storage = storageWith(1024 * MiB, { persisted: async () => false, persist });
        const sink = await Promise.race([
            createDiskStreamSink({ fileName: 'x', expectedSize: MiB, storage, inPlace: true, reservations: createStorageReservations(), openInPlace: async () => fakeSink() }),
            new Promise(resolve => setTimeout(() => resolve('stalled'), 200)),
        ]);
        expect(sink).not.toBe('stalled');
        expect(persist).toHaveBeenCalledTimes(1);
        expect(streamStoragePersisted()).toBeNull(); // still unanswered
        resetStreamStoragePersistence();
    });

    it('does not block a download when persistence is refused', async () => {
        const storage = storageWith(1024 * MiB, { persisted: async () => false, persist: async () => false });
        await requestStreamStoragePersistence({ storage, reset: true });
        const sink = await createDiskStreamSink({ fileName: 'x', expectedSize: MiB, storage,
            inPlace: true, reservations: createStorageReservations(), openInPlace: async () => fakeSink() });
        expect(typeof sink.write).toBe('function');
        expect(streamStoragePersisted()).toBe(false);
        await requestStreamStoragePersistence({ storage: {}, reset: true });
    });
});

describe('stored stream files', () => {
    const dirWith = (files) => ({
        getFileHandle: async (name) => {
            if (!(name in files)) throw Object.assign(Error('nope'), { name: 'NotFoundError' });
            return { getFile: async () => ({ size: files[name] }) };
        },
    });
    it('tells present, missing and damaged files apart', async () => {
        const getDirectory = async () => dirWith({ 'a-ok': 10, 'a-short': 4 });
        expect(await checkStoredStreamFile('a-ok', 10, { getDirectory })).toBe('present');
        expect(await checkStoredStreamFile('a-short', 10, { getDirectory })).toBe('damaged');
        expect(await checkStoredStreamFile('a-gone', 10, { getDirectory })).toBe('missing');
    });
    it('throws when OPFS itself is unavailable or fails', async () => {
        await expect(checkStoredStreamFile('a', 1, { getDirectory: async () => null })).rejects.toThrow();
        const broken = { getFileHandle: async () => { throw Object.assign(Error('x'), { name: 'InvalidStateError' }); } };
        await expect(checkStoredStreamFile('a', 1, { getDirectory: async () => broken })).rejects.toThrow();
    });
});

describe('saving a copy', () => {
    const big = () => new Blob([new Uint8Array(3 * MiB)]);
    it('writes a large file through the picker with progress', async () => {
        const chunks = [];
        const writable = { write: vi.fn(async value => { chunks.push(value.byteLength); }), close: vi.fn(async () => {}), abort: vi.fn() };
        const picker = vi.fn(async () => ({ createWritable: async () => writable }));
        const progress = [];
        expect(await saveFileCopy(big(), 'big.bin', { picker, onProgress: value => progress.push(value) })).toEqual({ ok: true, picked: true });
        expect(picker).toHaveBeenCalledWith({ suggestedName: 'big.bin' });
        expect(chunks.reduce((a, b) => a + b, 0)).toBe(3 * MiB);
        expect(writable.close).toHaveBeenCalled();
        expect(progress.at(-1)).toBe(100);
    });

    it('treats a cancelled picker as no action', async () => {
        const picker = async () => { throw Object.assign(Error('x'), { name: 'AbortError' }); };
        expect(await saveFileCopy(big(), 'big.bin', { picker })).toEqual({ ok: false, cancelled: true });
    });

    it('aborts the picked file when writing fails', async () => {
        const writable = { write: async () => { throw Error('disk full'); }, close: vi.fn(), abort: vi.fn(async () => {}) };
        const picker = async () => ({ createWritable: async () => writable });
        await expect(saveFileCopy(big(), 'big.bin', { picker })).rejects.toThrow('disk full');
        expect(writable.abort).toHaveBeenCalled();
        expect(writable.close).not.toHaveBeenCalled();
    });

    it('uses a link for small files, without a picker, and when the picker is refused', async () => {
        const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
        const clicks = [];
        const doc = { body: { append() {} }, createElement: () => ({ click() { clicks.push(this.download); }, remove() {} }) };
        const picker = vi.fn(async () => { throw Object.assign(Error('x'), { name: 'SecurityError' }); });
        await saveFileCopy(new Blob(['tiny']), 'a.txt', { picker, doc });
        expect(picker).not.toHaveBeenCalled();
        await saveFileCopy(big(), 'b.bin', { picker: undefined, doc });
        await saveFileCopy(big(), 'c.bin', { picker, doc });
        expect(clicks).toEqual(['a.txt', 'b.bin', 'c.bin']);
        create.mockRestore();
    });
});
