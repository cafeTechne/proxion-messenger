// In-place OPFS stream sink (R566-01). A dedicated module worker owns one
// FileSystemSyncAccessHandle per partial file and writes each verified block
// directly into it, then flushes. Unlike FileSystemWritableFileStream there is
// no swap file: a block is on disk before the resume cursor records it, so a
// page reload loses nothing that was verified.

const NAME = /^[^/\\\0]{1,255}$/;
// Stream files are named by transfer ID alone, so a listing of this origin's
// storage does not show what was received. Files from before December 12, 2026
// are `<transferId>-<file name>`; both forms are recognised, and the old form
// is renamed in place where the browser can move files.
const STREAM_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:-.+)?$/i;
export const streamFileTransferId = name => STREAM_FILE.exec(name)?.[1]?.toLowerCase() || null;
export const streamFileName = offer => offer.transferId;
export const legacyStreamFileName = offer => `${offer.transferId}-${offer.file.name}`;
const defaultRoot = () => globalThis.navigator?.storage?.getDirectory?.();
const notFound = error => error?.name === 'NotFoundError' || error?.name === 'TypeError';

/**
 * The OPFS name to use for an offer's stream file: the neutral name, unless a
 * file under the old name exists and cannot be renamed, in which case the old
 * name (so a partial download still resumes).
 */
export async function resolveStreamFileName(offer, { getRoot = defaultRoot } = {}) {
    const neutral = streamFileName(offer), legacy = legacyStreamFileName(offer);
    const root = await getRoot();
    if (!root) return neutral;
    try { await root.getFileHandle(neutral); return neutral; } catch (error) { if (!notFound(error)) return neutral; }
    let old;
    try { old = await root.getFileHandle(legacy); } catch { return neutral; }
    if (typeof old.move === 'function') {
        try { await old.move(neutral); return neutral; } catch { /* In use or unsupported: keep the old name. */ }
    }
    return legacy;
}

/** Removes an offer's stream file under either name. */
export async function removeStreamFile(offer, { getRoot = defaultRoot } = {}) {
    const root = await getRoot();
    if (!root) return;
    for (const name of [streamFileName(offer), legacyStreamFileName(offer)]) {
        try { await root.removeEntry(name); } catch (error) { if (!notFound(error)) throw error; }
    }
}

/**
 * Deletes every Proxion stream file in this origin's private storage (other
 * names are left alone). Returns false when a file could not be removed, for
 * instance while another tab is still writing it.
 */
export async function removeAllStreamFiles({ getRoot = defaultRoot } = {}) {
    let root;
    try { root = await getRoot(); } catch { return false; }
    if (!root || typeof root.entries !== 'function') return true;
    const names = [];
    for await (const [name, entry] of root.entries()) if (entry.kind === 'file' && streamFileTransferId(name)) names.push(name);
    let complete = true;
    for (const name of names) {
        try { await root.removeEntry(name); } catch (error) { if (!notFound(error)) complete = false; }
    }
    return complete;
}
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
        if (op === 'list') {
            const root = await getRoot(), files = [];
            for await (const [entryName, entry] of root.entries()) {
                if (entry.kind !== 'file' || !streamFileTransferId(entryName)) continue;
                let fileSize = null;
                try { fileSize = (await entry.getFile()).size; } catch { /* In use or unreadable. */ }
                files.push({ name: entryName, size: fileSize });
            }
            return { files };
        }
        if (typeof name !== 'string' || !NAME.test(name)) throw Error('Invalid stream file name');
        switch (op) {
        case 'remove-idle': {
            // Taking an exclusive handle fails while any tab still writes the file.
            if (open.has(name)) return { removed: false };
            const root = await getRoot();
            let file;
            try { file = await root.getFileHandle(name); } catch { return { removed: false }; }
            try { (await file.createSyncAccessHandle()).close(); } catch { return { removed: false }; }
            await root.removeEntry(name);
            return { removed: true };
        }
        case 'open': {
            if (open.has(name)) throw Error('Stream file already open');
            const root = await getRoot();
            const file = await root.getFileHandle(name, { create: true });
            const access = await file.createSyncAccessHandle();
            open.set(name, access);
            return { size: access.getSize() };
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
            const access = handleFor(name);
            if (access.write(bytes, { at: offset }) !== bytes.byteLength) throw Error('Short stream write');
            access.flush();
            return { written: bytes.byteLength };
        }
        case 'close': {
            if (!safeInt(size)) throw Error('Invalid stream size');
            const access = handleFor(name);
            access.truncate(size);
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
    try { await rpc({ op: 'open', name: fileName }); } catch (error) {
        // Another tab or worker holds the sync handle for this file.
        if (error?.name === 'NoModificationAllowedError') throw Object.assign(Error('Stream file in use'), { code: 'stream_in_use', cause: error });
        throw unavailable(error);
    }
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

const defaultCall = message => workerChannel(defaultWorker).call(message);

/** Stream-named files in OPFS with their sizes (null when unreadable). */
export async function listStreamFiles({ call = defaultCall } = {}) {
    return (await call({ op: 'list' })).files;
}

/**
 * Removes stream files whose transfer has no cursor row in the shared database
 * (every account on this device), skipping any file still being written.
 * `knownTransferIds` resolves to the set of transfer ids that must be kept.
 */
export async function sweepOrphanStreamFiles({ knownTransferIds, call = defaultCall }) {
    const files = await listStreamFiles({ call });
    if (!files.length) return { removed: [] };
    const keep = await knownTransferIds();
    const removed = [];
    for (const file of files) {
        if (keep.has(streamFileTransferId(file.name))) continue;
        if ((await call({ op: 'remove-idle', name: file.name })).removed) removed.push(file.name);
    }
    return { removed };
}

/** Count and bytes of large-file storage on this device, across all chats. */
export async function streamStorageUsage({ call = defaultCall } = {}) {
    const files = await listStreamFiles({ call });
    return { count: files.length, bytes: files.reduce((sum, file) => sum + (file.size || 0), 0) };
}
