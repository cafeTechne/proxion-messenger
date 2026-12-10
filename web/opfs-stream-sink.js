// In-place OPFS stream sink (R566-01). A dedicated module worker owns one
// FileSystemSyncAccessHandle per partial file and writes each verified block
// directly into it, then flushes. Unlike FileSystemWritableFileStream there is
// no swap file: a block is on disk before the resume cursor records it, so a
// page reload loses nothing that was verified.

const NAME = /^[^/\\\0]{1,255}$/;
const MAX_READ = 4 * 1024 * 1024;
const unavailable = cause => Object.assign(Error('In-place stream storage unavailable'), { code: 'stream_sink_unavailable', cause });

// Worker-side request handler. `getRoot` resolves the OPFS root directory.
export function createOpfsStreamHost({ getRoot = () => globalThis.navigator.storage.getDirectory() } = {}) {
    const open = new Map(); // name -> FileSystemSyncAccessHandle
    const handleFor = name => {
        const handle = open.get(name);
        if (!handle) throw Error('Stream file not open');
        return handle;
    };
    const release = name => {
        const handle = open.get(name);
        if (!handle) return false;
        open.delete(name);
        try { handle.flush(); } finally { handle.close(); }
        return true;
    };
    const safeInt = v => Number.isSafeInteger(v) && v >= 0;

    return async function handle({ op, name, offset, length, bytes, size }) {
        if (typeof name !== 'string' || !NAME.test(name)) throw Error('Invalid stream file name');
        switch (op) {
        case 'open': {
            if (open.has(name)) throw Error('Stream file already open');
            const root = await getRoot();
            const file = await root.getFileHandle(name, { create: true });
            const handle = await file.createSyncAccessHandle();
            open.set(name, handle);
            return { size: handle.getSize() };
        }
        case 'size':
            return { size: handleFor(name).getSize() };
        case 'read': {
            if (!safeInt(offset) || !safeInt(length) || length > MAX_READ) throw Error('Invalid stream read');
            const out = new Uint8Array(length);
            const read = handleFor(name).read(out, { at: offset });
            return { bytes: read === length ? out : out.slice(0, read) };
        }
        case 'write': {
            if (!safeInt(offset) || !(bytes instanceof Uint8Array)) throw Error('Invalid stream write');
            const handle = handleFor(name);
            if (handle.write(bytes, { at: offset }) !== bytes.byteLength) throw Error('Short stream write');
            handle.flush();
            return { written: bytes.byteLength };
        }
        case 'close': {
            if (!safeInt(size)) throw Error('Invalid stream size');
            const handle = handleFor(name);
            handle.truncate(size);
            release(name);
            return { closed: true };
        }
        case 'release':
            return { released: release(name) };
        case 'remove': {
            try { release(name); } catch { /* Already unusable; remove anyway. */ }
            const root = await getRoot();
            try { await root.removeEntry(name); } catch (error) { if (error?.name !== 'NotFoundError') throw error; }
            return { removed: true };
        }
        default:
            throw Error('Unknown stream file operation');
        }
    };
}

// Main-thread RPC over one shared worker.
let sharedChannel = null;
function workerChannel(makeWorker) {
    if (sharedChannel) return sharedChannel;
    const worker = makeWorker();
    const waiting = new Map();
    let nextId = 1;
    const failAll = error => { for (const { reject } of waiting.values()) reject(error); waiting.clear(); };
    worker.onmessage = ({ data }) => {
        const entry = waiting.get(data?.id);
        if (!entry) return;
        waiting.delete(data.id);
        if (data.ok) entry.resolve(data.result); else entry.reject(Object.assign(Error(data.error || 'Stream file error'), { name: data.name || 'Error' }));
    };
    worker.onerror = event => { event?.preventDefault?.(); failAll(unavailable()); sharedChannel = null; };
    sharedChannel = {
        call(message) {
            const id = nextId++;
            return new Promise((resolve, reject) => {
                waiting.set(id, { resolve, reject });
                worker.postMessage({ ...message, id });
            });
        },
    };
    return sharedChannel;
}

// Sync access handles exist only inside dedicated workers, so the main thread
// can only check for a worker and OPFS; the worker's `open` is the real test and
// callers fall back to a writable when it fails.
export function inPlaceStreamSupported(scope = globalThis) {
    return typeof scope.Worker === 'function'
        && typeof scope.navigator?.storage?.getDirectory === 'function';
}

const defaultWorker = () => new Worker(new URL('./opfs-stream-worker.js', import.meta.url), { type: 'module', name: 'proxion-opfs-stream' });

/**
 * Opens (or reopens) `fileName` in place. `call` overrides the transport for
 * tests; by default a shared module worker serves every sink.
 */
export async function createOpfsStreamSink({ fileName, expectedSize, call = null, makeWorker = defaultWorker }) {
    if (typeof fileName !== 'string' || !NAME.test(fileName) || !Number.isSafeInteger(expectedSize) || expectedSize < 0) {
        throw unavailable();
    }
    const rpc = call || (message => workerChannel(makeWorker).call(message));
    try { await rpc({ op: 'open', name: fileName }); } catch (error) { throw unavailable(error); }
    let state = 'open';
    const live = () => { if (state !== 'open') throw Error('Stream sink closed'); };
    return {
        isOpfs: true,
        inPlace: true,
        fileName,
        // Copies the block: the receiver still reads it after write returns.
        async write(offset, bytes) { live(); await rpc({ op: 'write', name: fileName, offset, bytes: new Uint8Array(bytes) }); },
        async close() { live(); state = 'closed'; await rpc({ op: 'close', name: fileName, size: expectedSize }); },
        // Every write is already flushed in place.
        async checkpoint() { live(); },
        async suspend() { if (state !== 'open') return; state = 'suspended'; await rpc({ op: 'release', name: fileName }); },
        async abort() { if (state === 'aborted') return; state = 'aborted'; await rpc({ op: 'remove', name: fileName }); },
        async committed() {
            live();
            const { size } = await rpc({ op: 'size', name: fileName });
            return {
                size,
                async readSlice(offset, length) {
                    live();
                    return (await rpc({ op: 'read', name: fileName, offset, length })).bytes;
                },
            };
        },
    };
}
