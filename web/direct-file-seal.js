// Encrypts every row of the file transfer database under App Lock. It wraps the
// object stores, so the code above reads and writes plain rows:
//   - a row is stored as AES-256-GCM ciphertext (`box`), bound to its store and key;
//   - WebIDs and device IDs inside keys and index values become keyed tags, so
//     prefix ranges and indexes still work and name no one;
//   - already-sealed byte fields stay beside the box.
// The cipher is synchronous because an IndexedDB transaction cannot wait for
// WebCrypto. Keys are byte arrays, copied per operation and zeroed afterwards.
import { gcm, hmac, sha384 } from './pq.bundle.js';

// Index key paths: these stay as fields (tagged); everything is also in the box.
const LOOKUP = new Set(['key', 'scope', 'owner', 'peer', 'transferId', 'id', 'transfer', 'original', 'events', 'activeUntil', 'compactedAt', 'request']);
const SEALED_BYTES = new Set(['bytes', 'sealedBlob']);
const NAMES = /(?:https?:\/\/|did:)[^"\\]+/g;
const IV = 12;
const utf8 = new TextEncoder(), text = new TextDecoder();

const b64 = bytes => { let s = ''; for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768)); return btoa(s); };
const unb64 = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));
// File data stays beside the box: sealed bytes, or a Blob not yet sealed.
const beside = (name, value) => value instanceof Blob || SEALED_BYTES.has(name) && (value instanceof ArrayBuffer || ArrayBuffer.isView(value));
const encodeBytes = (_name, value) => value instanceof Uint8Array ? { $u8: b64(value) } : value instanceof ArrayBuffer ? { $ab: b64(new Uint8Array(value)) } : value;
const decodeBytes = (_name, value) => typeof value?.$u8 === 'string' ? unb64(value.$u8) : typeof value?.$ab === 'string' ? unb64(value.$ab).buffer : value;

/** The two keys for this database, derived from the App Lock sealer's keyed tags. */
export async function directRowKeys(sealer) {
    const derive = async label => unb64((await sealer.tag(label)).replace(/-/g, '+').replace(/_/g, '/')).slice(0, 32);
    return { enc: await derive('proxion-direct-file-rows-v1'), mac: await derive('proxion-direct-file-names-v1') };
}

export function directRowCodec(keys) {
    const enc = keys.enc.slice(), mac = keys.mac.slice();
    const tag = name => '~' + b64(hmac(sha384, mac, utf8.encode(name))).slice(0, 40);
    const blind = value => typeof value === 'string' ? value.replace(NAMES, tag) : Array.isArray(value) ? value.map(blind) : value;
    const range = value => {
        if (value === null || typeof value !== 'object' || Array.isArray(value) || !('lower' in value && 'upper' in value)) return blind(value);
        const { lower, upper, lowerOpen, upperOpen, constructor: Range } = value;
        if (lower === undefined) return Range.upperBound(blind(upper), upperOpen);
        if (upper === undefined) return Range.lowerBound(blind(lower), lowerOpen);
        return Range.bound(blind(lower), blind(upper), lowerOpen, upperOpen);
    };
    const bound = (table, key) => utf8.encode(JSON.stringify([table, key]));
    function seal(table, row) {
        const out = {}, inner = {};
        for (const [name, value] of Object.entries(row)) {
            if (beside(name, value)) out[name] = value;
            else { inner[name] = value; if (LOOKUP.has(name)) out[name] = blind(value); }
        }
        const iv = crypto.getRandomValues(new Uint8Array(IV)), plain = utf8.encode(JSON.stringify(inner, encodeBytes));
        const sealed = gcm(enc, iv, bound(table, out.key)).encrypt(plain);
        plain.fill(0);
        out.box = new Uint8Array(IV + sealed.length); out.box.set(iv); out.box.set(sealed, IV);
        return out;
    }
    function open(table, row) {
        if (!row || row.box === undefined) return row;
        const plain = gcm(enc, row.box.subarray(0, IV), bound(table, row.key)).decrypt(row.box.subarray(IV));
        const out = JSON.parse(text.decode(plain), decodeBytes);
        plain.fill(0);
        for (const [name, value] of Object.entries(row)) if (beside(name, value)) out[name] = value;
        return out;
    }
    return { seal, open, blind, range, dispose() { enc.fill(0); mac.fill(0); } };
}

// A request whose result is transformed before the caller's handler sees it.
function wrapRequest(real, map) {
    const request = { onsuccess: null, onerror: null, result: undefined, get error() { return real.error; } };
    real.onsuccess = () => { request.result = map(real.result); request.onsuccess?.({ target: request }); };
    real.onerror = event => request.onerror?.(event);
    return request;
}

function wrapSource(source, table, codec) {
    const range = value => value === undefined || value === null ? value : codec.range(value);
    const open = row => codec.open(table, row);
    const cursor = real => real && {
        get value() { return open(real.value); },
        continue: key => key === undefined ? real.continue() : real.continue(codec.blind(key)),
        advance: count => real.advance(count),
        update: row => wrapRequest(real.update(codec.seal(table, row)), value => value),
        delete: () => wrapRequest(real.delete(), value => value),
    };
    const same = value => value;
    return {
        put: row => wrapRequest(source.put(codec.seal(table, row)), same),
        add: row => wrapRequest(source.add(codec.seal(table, row)), same),
        get: key => wrapRequest(source.get(range(key)), open),
        getAll: (key, count) => wrapRequest(source.getAll(range(key), count), rows => rows.map(open)),
        getAllKeys: (key, count) => wrapRequest(source.getAllKeys(range(key), count), same),
        count: key => wrapRequest(source.count(range(key)), same),
        delete: key => wrapRequest(source.delete(range(key)), same),
        openCursor: (key, direction) => wrapRequest(source.openCursor(range(key), direction), cursor),
        index: name => wrapSource(source.index(name), table, codec),
    };
}

/** `stores` as directFileTransaction hands them out: one store, or a map by table name. */
export function sealStores(tables, stores, codec) {
    return Array.isArray(tables)
        ? Object.fromEntries(tables.map(name => [name, wrapSource(stores[name], name, codec)]))
        : wrapSource(stores, tables, codec);
}

/** Rewrites rows stored before this layer, in the caller's read-write transaction. */
export function sealPlainRows(tables, stores, codec) {
    for (const table of tables) {
        const request = stores[table].openCursor();
        request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) return;
            const row = cursor.value;
            if (row.box === undefined) {
                const sealed = codec.seal(table, row);
                // A tagged key moves the row, so the old one is removed first.
                if (sealed.key !== row.key) { cursor.delete(); stores[table].put(sealed); } else cursor.update(sealed);
            }
            cursor.continue();
        };
    }
}
