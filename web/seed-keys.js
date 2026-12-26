// Seed-held classical keys. The device's Ed25519 identity and (in e2e.js) the
// X25519 DM key and AES state key are kept as raw seeds sealed under the App
// Lock data key, and imported as non-extractable CryptoKeys after unlock. A
// copied browser profile holds only sealed bytes, and the seeds can be put in
// a key backup (exportRecoverableKeys in e2e.js).
//
// Records made before this (non-extractable CryptoKeys stored by structured
// clone, outside App Lock) cannot be exported, so they are replaced once by
// fresh seed-held keys; see e2e.js _rotateLegacyIdentity and
// loadDeviceIdentity below.

const PKCS8_PREFIX = {
    Ed25519: [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20],
    X25519: [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20],
};

export function b64uEncode(bytes) {
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function b64uDecode(text) {
    if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) throw Error('bad base64url');
    let s = text.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}
const seed32 = bytes => { if (!(bytes instanceof Uint8Array) || bytes.length !== 32) throw Error('seed must be 32 bytes'); return bytes; };

function pkcs8(alg, seed) {
    const der = new Uint8Array(48);
    der.set(PKCS8_PREFIX[alg]); der.set(seed32(seed), 16);
    return der;
}

// The public half from a seed: WebCrypto cannot derive it from a
// non-extractable key, so a short-lived extractable import gives the JWK.
async function _okpFromSeed(alg, seed, usages) {
    const temp = await crypto.subtle.importKey('pkcs8', pkcs8(alg, seed), { name: alg }, true, usages);
    const jwk = await crypto.subtle.exportKey('jwk', temp);
    const priv = await crypto.subtle.importKey('jwk', jwk, { name: alg }, false, usages);
    const x = jwk.x;
    jwk.d = null;
    return { priv, x };
}

/** X25519 key agreement key from a 32-byte private scalar: { priv (non-extractable), pub (b64url) }. */
export async function x25519FromSeed(seed) {
    const { priv, x } = await _okpFromSeed('X25519', seed, ['deriveBits']);
    return { priv, pub: x };
}

/** Ed25519 signing key from a 32-byte seed: { priv (non-extractable), pubKey (verify), pubJwk, pubBytes }. */
export async function ed25519FromSeed(seed) {
    const { priv, x } = await _okpFromSeed('Ed25519', seed, ['sign']);
    const pubJwk = { kty: 'OKP', crv: 'Ed25519', x };
    const pubKey = await crypto.subtle.importKey('jwk', pubJwk, { name: 'Ed25519' }, true, ['verify']);
    return { priv, pubKey, pubJwk, pubBytes: b64uDecode(x) };
}

/** AES-256-GCM key (non-extractable) from 32 raw bytes. */
export function aesFromRaw(raw) {
    return crypto.subtle.importKey('raw', seed32(raw), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export const newSeed = () => crypto.getRandomValues(new Uint8Array(32));

// ── The device's Ed25519 identity (IndexedDB proxion-identity / keys / identity) ──

const ID_DB = 'proxion-identity', ID_STORE = 'keys', ID_KEY = 'identity', ID_PURPOSE = 'identity-seed';

function _openIdentityDb(idb = globalThis.indexedDB) {
    return new Promise((resolve, reject) => {
        if (!idb) { reject(Error('no-indexeddb')); return; }
        const req = idb.open(ID_DB, 1);
        req.onupgradeneeded = e => { const db = e.target.result; if (!db.objectStoreNames.contains(ID_STORE)) db.createObjectStore(ID_STORE); };
        req.onsuccess = e => resolve(e.target.result);
        req.onerror = e => reject(e.target.error);
    });
}
function _get(db) {
    return new Promise((resolve, reject) => {
        const r = db.transaction(ID_STORE, 'readonly').objectStore(ID_STORE).get(ID_KEY);
        r.onsuccess = () => resolve(r.result || null);
        r.onerror = () => reject(r.error);
    });
}
// Writes `next` only while the stored record is still `expected` (another tab
// may have replaced it); resolves with the record that is stored afterwards.
function _swap(db, expected, next) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(ID_STORE, 'readwrite'), store = tx.objectStore(ID_STORE);
        let result = null;
        const r = store.get(ID_KEY);
        r.onsuccess = () => {
            result = r.result || null;
            const same = expected === null ? result === null : result !== null && _sameRecord(result, expected);
            if (same) { store.put(next, ID_KEY); result = next; }
        };
        tx.oncomplete = () => resolve(result);
        tx.onabort = tx.onerror = () => reject(tx.error || Error('Key storage failed'));
    });
}
const _sameRecord = (a, b) => a === b || (a?.sealed !== undefined ? a.sealed === b?.sealed : a?.did === b?.did && b?.sealed === undefined);

export const isLegacyIdentityRecord = rec => !!rec && rec.sealed === undefined && !!rec.privateKey && typeof rec.did === 'string';

async function _sealedRecord(sealer, seed, did) {
    return { v: 2, sealed: await sealer.seal({ seed: b64uEncode(seed), did }, ID_PURPOSE, ID_KEY) };
}
async function _openRecord(sealer, rec) {
    const inner = await sealer.open(rec.sealed, ID_PURPOSE, ID_KEY);
    if (!inner || typeof inner.seed !== 'string' || typeof inner.did !== 'string') throw Error('identity record unreadable');
    const seed = b64uDecode(inner.seed);
    const keys = await ed25519FromSeed(seed);
    seed.fill(0);
    return { ...keys, did: inner.did };
}

/**
 * Loads (or creates) this device's Ed25519 identity.
 *   sealer         App Lock record sealer (required for seed-held records)
 *   didFromPub     pubBytes -> did:key string
 *   legacyJwk      { priv, pub } JWK strings from the pre-IndexedDB localStorage layout, if any
 *   rotateLegacy   true when a legacy non-extractable key may be replaced by a new one
 *                  (its DID is only a signer, not the account identity)
 * Returns { privKey, pubKey, pubJwk, did, rotated, legacy }. `legacy` is true when a
 * non-extractable key was kept as it is.
 */
export async function loadDeviceIdentity({ sealer, didFromPub, legacyJwk = null, rotateLegacy = false, idb = globalThis.indexedDB }) {
    const db = await _openIdentityDb(idb);
    try {
        let rec = await _get(db);
        if (rec && rec.sealed !== undefined) {
            if (!sealer) throw Error('App lock is locked');
            const k = await _openRecord(sealer, rec);
            return { privKey: k.priv, pubKey: k.pubKey, pubJwk: k.pubJwk, did: k.did, rotated: false, legacy: false };
        }
        if (isLegacyIdentityRecord(rec) && !(rotateLegacy && sealer)) {
            return { privKey: rec.privateKey, pubKey: rec.publicKey || null, pubJwk: null, did: rec.did, rotated: false, legacy: true };
        }
        if (!sealer) throw Error('App lock is locked');
        // A seed: the old extractable localStorage key is kept (same DID), else a new one.
        let seed = null, rotated = false;
        if (!rec && legacyJwk?.priv) {
            try { const d = JSON.parse(legacyJwk.priv).d; seed = b64uDecode(d); if (seed.length !== 32) seed = null; } catch { seed = null; }
        }
        if (!seed) { seed = newSeed(); rotated = !!rec; }
        const keys = await ed25519FromSeed(seed);
        const did = didFromPub(keys.pubBytes);
        const next = await _sealedRecord(sealer, seed, did);
        seed.fill(0);
        const stored = await _swap(db, rec, next);
        if (stored !== next) {
            // Another tab stored an identity first: use that one.
            if (stored?.sealed === undefined) return loadDeviceIdentity({ sealer, didFromPub, legacyJwk: null, rotateLegacy, idb });
            const k = await _openRecord(sealer, stored);
            return { privKey: k.priv, pubKey: k.pubKey, pubJwk: k.pubJwk, did: k.did, rotated: false, legacy: false };
        }
        return { privKey: keys.priv, pubKey: keys.pubKey, pubJwk: keys.pubJwk, did, rotated, legacy: false };
    } finally {
        db.close();
    }
}

/** The Ed25519 seed (bytes) of a seed-held identity, or null (legacy key, none, or locked). For key backup only. */
export async function exportIdentitySeed({ sealer, idb = globalThis.indexedDB }) {
    if (!sealer) return null;
    const db = await _openIdentityDb(idb);
    try {
        const rec = await _get(db);
        if (!rec || rec.sealed === undefined) return null;
        const inner = await sealer.open(rec.sealed, ID_PURPOSE, ID_KEY);
        return typeof inner?.seed === 'string' ? b64uDecode(inner.seed) : null;
    } finally {
        db.close();
    }
}

/**
 * Replaces this browser's Ed25519 identity with one from a key backup (the
 * record stays sealed under App Lock). Returns the DID. For key backup restore only.
 */
export async function storeIdentitySeed({ sealer, seed, didFromPub, idb = globalThis.indexedDB }) {
    if (!sealer) throw Error('App lock is locked');
    const keys = await ed25519FromSeed(seed32(seed));
    const did = didFromPub(keys.pubBytes);
    const next = await _sealedRecord(sealer, seed, did);
    const db = await _openIdentityDb(idb);
    try {
        await new Promise((resolve, reject) => {
            const tx = db.transaction(ID_STORE, 'readwrite');
            tx.objectStore(ID_STORE).put(next, ID_KEY);
            tx.oncomplete = () => resolve();
            tx.onabort = tx.onerror = () => reject(tx.error || Error('Key storage failed'));
        });
    } finally {
        db.close();
    }
    return did;
}
