/**
 * web/e2e.js — Double Ratchet E2E encryption for Proxion DMs (Phase 2)
 *
 * Key exchange: X25519 ECDH. Each direction switch rotates the DH ratchet key,
 * re-derives the root key, and starts a new symmetric chain (break-in recovery).
 * State: AES-256-GCM encrypted under a per-device key, kept in localStorage and in
 * a per-device pod copy; the newest copy wins on load (see loadRatchetState).
 *
 * Phase 1 states (no rootKey field) are silently discarded on load.
 */
import { solidSession, podStorageRoot, authContext } from './auth.js';
import { isPeerPodRootAllowed } from './ssrf.js';
import { podPublishIdentityAcl } from './pod.js';
import { MLKEM1024_P384 } from './pq-kem.js';
import { openDrop } from './sealed-drop.js';
import { MLDSA87 } from './pq-sign.js';
import { loadSigner, loadKem, kemKeyPair, kemEncapsulate, kemDecapsulate, resetPq, lockPq, unlockPq } from './pq-wasm.js';
import { unwrapRoomKey } from './room-e2e.js';
import { isSealedRecord } from './applock-vault.js';
import { appStorage } from './sealed-local.js';
import { x25519FromSeed, aesFromRaw, newSeed, exportIdentitySeed } from './seed-keys.js';
import { unb64uStrict } from './key-backup.js';

export class E2EDecryptError extends Error {
    constructor(msg) { super(msg); this.name = 'E2EDecryptError'; }
}

// Thrown by ratchetDecrypt({ allowInit: false }) when no session exists for the
// peer: the caller has not authenticated the sender, so the message must not
// start one. A subclass, so existing E2EDecryptError handling still applies.
export class E2ENoSessionError extends E2EDecryptError {
    constructor(msg) { super(msg); this.name = 'E2ENoSessionError'; }
}

// Thrown when a message cannot be read because this device holds no session the
// sender could be writing on: none at all, or only an unanswered start of its
// own. The sender is still on a session from before this browser's keys were
// replaced or restored (docs/KEY_BACKUP.md, "Replacing keys"); trying again
// cannot help. A subclass, so existing E2EDecryptError handling still applies.
export class E2EStaleSessionError extends E2EDecryptError {
    constructor(msg) { super(msg); this.name = 'E2EStaleSessionError'; }
}

const _ENC = new TextEncoder();
const _DEC = new TextDecoder();
// Most message keys one incoming message may make us derive and buffer, per
// chain step (anti-DoS bound on work per message; msg_num and pn come off the wire).
export const MAX_SKIP = 20;
// Most skipped message keys kept across all chains; the oldest are evicted first.
export const MAX_SKIPPED_KEYS = 100;

export let e2eSupported = false;

let _myPrivKey   = null;  // CryptoKey (X25519, non-extractable, deriveBits)
let _myPubB64u   = null;  // base64url-encoded 32-byte X25519 public key
let _stateEncKey = null;  // CryptoKey AES-256-GCM (for encrypting ratchet state)
// Post-quantum DM handshake (X-Wing): this device's static key. The seed is kept
// in IndexedDB encrypted under the state key; null when that store is unusable.
// Both PQ identity keys are loaded into pq-wasm.js's Worker (noble on this
// thread without one); this module holds only { publicKey, decapsulate/sign }.
let _myXwing = null, _myXwingPubB64u = null, _myMldsa = null;
function _dropPqKeys() {
    _myXwing?.release(); _myMldsa?.signer?.release();
    _myXwing = _myXwingPubB64u = null; _myMldsa = null;
    _dropRetiredXwing();
}
let _sealer = null, _sealRequired = false;
// Set while the App Lock is locked; 'reload' when it dropped loaded PQ keys.
let _pqLockState = null;

/**
 * Sets the app-lock record sealer for ratchet state, DM send jobs, the
 * seed-held identity and PQ seeds. Locking (no sealer, sealing required) also
 * ends the PQ Worker and the identity keys in it; the public keys stay known.
 * Unlocking loads them again into a fresh Worker.
 */
export function e2eSetSealer(sealer, { required = !!sealer } = {}) {
    _sealer = sealer || null;
    _sealRequired = !!sealer || !!required;
    if (_sealRequired && !_sealer) {
        for (const k in _stateCache) delete _stateCache[k];
        const loaded = !!(_myXwing || _myMldsa?.signer);
        _myXwing?.release(); _myMldsa?.signer?.release();
        _myXwing = null;
        _dropRetiredXwing();
        if (_myMldsa) _myMldsa = { signer: null, pub: _myMldsa.pub };
        _pqLockState = loaded || _pqLockState === 'reload' ? 'reload' : 'reset';
        lockPq();
    } else if (_pqLockState) {
        const reload = _pqLockState === 'reload';
        _pqLockState = null;
        unlockPq();
        // Reinitialise so the keys are read and loaded again; DM work waits for it.
        _initDone = false; _initPromise = null;
        if (reload) initE2E().catch(() => {});
    }
}
let _initDone    = false;
let _initPromise = null;
const _stateCache = {};   // peerId -> state (in-memory, cleared on reset)

// Private runtime state is owned by one account. Session generations cancel
// async work without changing persisted account/device namespaces.
let _runtimeOwner = undefined, _runtimeEpoch = null, _runtimeGeneration = 0;
let _activityCheck = () => true, _wasActive = true;
export function setE2EActivityCheck(current) {
    _activityCheck = current; _runtimeGeneration++; _initPromise = null;
}
export class E2EContextError extends Error {
    constructor() { super('Encryption context changed; retry after signing in'); this.name = 'E2EContextError'; }
}
function _syncRuntime() {
    const context = authContext();
    if (_runtimeOwner !== context.webId) {
        _runtimeOwner = context.webId;
        _myPrivKey = _myPubB64u = _stateEncKey = null; _dropPqKeys();
        // Another account: end the PQ Worker and any key still in it.
        resetPq();
        _initDone = false; e2eSupported = false; _publishedEpoch = null;
        for (const key in _stateCache) delete _stateCache[key];
    }
    const active = !!_activityCheck();
    if (_runtimeEpoch !== context.epoch || active !== _wasActive) {
        _wasActive = active;
        _runtimeEpoch = context.epoch;
        _runtimeGeneration++;
        _initPromise = null;
    }
    return context;
}
function _cryptoContext() {
    const auth = _syncRuntime(), generation = _runtimeGeneration;
    const current = () => {
        const next = _syncRuntime();
        return generation === _runtimeGeneration && _activityCheck() && (!next.webId || next.authenticated);
    };
    return { webId: auth.webId, generation, current,
        assert: () => { if (!current()) throw new E2EContextError(); } };
}
async function _ready(context) {
    context.assert();
    await initE2E();
    context.assert();
}

// Per-peer serialization. ratchetEncrypt/ratchetDecrypt each load -> mutate ->
// saveRatchetState (a wholesale replace of the cached state); if a send and a
// pod-drain receive for the same peer interleave across awaits, the later save
// reverts the other's advance, corrupting the chain ("already consumed" /
// dropped messages). Run one ratchet op per peer at a time via a promise chain.
const _peerQueues = {};   // peerId -> tail promise of the queue
function _serialize(peerId, fn) {
    const context = _cryptoContext();
    const key = JSON.stringify([context.webId, context.generation, peerId]);
    const prev = _peerQueues[key] || Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
        context.assert();
        const result = await fn(context);
        context.assert();
        return result;
    });
    const tail = run.catch(() => {});
    _peerQueues[key] = tail;
    tail.then(() => { if (_peerQueues[key] === tail) delete _peerQueues[key]; });
    return run;
}

// Resolves once every ratchet operation queued so far has finished and saved
// its state, so another tab can take over without loading a stale session.
export async function ratchetIdle() {
    for (;;) {
        const tails = Object.values(_peerQueues);
        await Promise.all(tails);
        if (Object.values(_peerQueues).every((q, i) => q === tails[i]) && Object.keys(_peerQueues).length === tails.length) return;
    }
}

// ── Key store (R110): non-extractable identity + state key in IndexedDB ───────
// CryptoKeys stored here are structured-cloned and non-extractable, so an XSS
// cannot exfiltrate the X25519 private scalar the way it could from the old
// localStorage JWK (and the state-encryption key derived from it). Falls back to
// the legacy localStorage keypair when IndexedDB is unavailable.
const _KEY_DB = 'proxion-e2e-keys';
const _KEY_STORE = 'keys';
let _keyDbPromise = null;
function _openKeyDb() {
    if (_keyDbPromise) return _keyDbPromise;
    _keyDbPromise = new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') { reject(new Error('no-indexeddb')); return; }
        const req = indexedDB.open(_KEY_DB, 1);
        req.onupgradeneeded = (e) => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains(_KEY_STORE)) db.createObjectStore(_KEY_STORE);
        };
        req.onsuccess = (e) => resolve(e.target.result);
        req.onerror = (e) => reject(e.target.error);
    }).catch((err) => { _keyDbPromise = null; throw err; });
    return _keyDbPromise;
}
async function _idbGetKeys(recKey) {
    const db = await _openKeyDb();
    return new Promise((resolve, reject) => {
        const r = db.transaction(_KEY_STORE, 'readonly').objectStore(_KEY_STORE).get(recKey);
        r.onsuccess = () => resolve(r.result || null);
        r.onerror = () => reject(r.error);
    });
}
// Atomic insert/legacy claim: concurrent tabs cannot replace an identity or
// let two accounts adopt the same unclaimed legacy key.
async function _idbEnsureKeys(candidate, recKey, legacy, context) {
    const db = await _openKeyDb();
    context.assert();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(_KEY_STORE, 'readwrite'), store = tx.objectStore(_KEY_STORE);
        let result;
        const read = store.get(recKey);
        const claim = store.get('legacy-owner');
        claim.onsuccess = () => {
            if (!context.current()) { tx.abort(); return; }
            result = read.result;
            if (!result) {
                const owner = claim.result || _legacyClaimant();
                const useLegacy = legacy && context.webId && (!owner || owner === context.webId);
                result = useLegacy ? legacy : candidate;
                store.put(result, recKey);
                if (useLegacy) {
                    // Reserve the local fallback claim before this transaction
                    // can finish; a subsequent storage outage must honor it.
                    _setLegacyClaimant(context.webId);
                    store.put(context.webId, 'legacy-owner');
                }
            }
        };
        tx.oncomplete = () => resolve({ record: result, claimant: claim.result || (result === legacy ? context.webId : null) });
        tx.onabort = tx.onerror = () => reject(context.current() ? (tx.error || Error('Key storage failed')) : new E2EContextError());
    });
}

// ── Per-account namespacing (R134) ────────────────────────────────────────────
// The identity key, cached peer keys, ratchet state and verification badges were
// stored under a single global key ('self' / bare localStorage names). Two Solid
// accounts signed in on the same browser therefore shared ONE E2E identity: the
// second account adopted the first's private key and trust marks. Bind all of it
// to the signed-in WebID instead, mirroring accountDbName() in auth.js. When no
// pod account is signed in (gateway/local-only mode) the bare names are kept, so
// that single-identity case is unchanged.
//
// Migration is deliberately non-destructive: the FIRST account to sign in claims
// the pre-existing legacy identity (copying it into its namespace and recording a
// one-account marker), and the legacy record is NEVER deleted. A regenerated
// identity key is irreversible — it changes the user's public key and voids every
// peer's verification — so the legacy key can only ever be claimed, not replaced.
const _LEGACY_ID = 'self';
const _LEGACY_CLAIM_KEY = 'proxion_e2e_legacy_claimed';   // WebID that claimed legacy 'self'
// Peer-scoped localStorage families that must not bleed across accounts.
const _LS_PEER_PREFIXES = [
    'proxion_e2e_state_', 'proxion_e2e_peer_pub_', 'proxion_e2e_verified_', 'proxion_verified_',
    'proxion_e2e_peer_xwing_', 'proxion_e2e_peer_pq_', 'proxion_e2e_peer_epoch_',
];

function _currentWebId() {
    return _syncRuntime().webId;
}

// IndexedDB record key for the identity: account-scoped when signed in, else 'self'.
// Account-scope a localStorage key to the signed-in WebID (mirrors accountDbName).
// Exported so the UI modules that read/write these keys stay consistent.
export function e2eScopedKey(key) {
    const webId = _currentWebId();
    return webId ? key + '::' + webId : key;
}

function _legacyClaimant() {
    try { return appStorage.getItem(_LEGACY_CLAIM_KEY); } catch { return null; }
}
function _setLegacyClaimant(webId) {
    try { appStorage.setItem(_LEGACY_CLAIM_KEY, webId); } catch { /* ignore */ }
}

// Move any un-namespaced legacy peer-cache entries into this account's namespace
// and drop the legacy originals, so a second account signed in later cannot read
// the first account's cached peer keys or verification marks. Only pure-legacy
// keys (no '::' account suffix) are touched; runs once, under the legacy claim.
function _migrateLegacyLsCaches(webId) {
    try {
        const move = [];
        for (let i = 0; i < appStorage.length; i++) {
            const k = appStorage.key(i);
            if (!k || k.includes('::')) continue;
            if (_LS_PEER_PREFIXES.some((p) => k.startsWith(p))) move.push(k);
        }
        for (const k of move) {
            const v = appStorage.getItem(k);
            if (v !== null) appStorage.setItem(k + '::' + webId, v);
            appStorage.removeItem(k);
        }
    } catch { /* ignore */ }
}

// ── Seed-held identity (App Lock) ─────────────────────────────────────────────
// With App Lock open, the X25519 DM key and the AES state key are stored as raw
// bytes sealed under the App Lock data key ({ v: 3, sealed }) and imported as
// non-extractable CryptoKeys at runtime. A record made before that holds
// non-extractable CryptoKeys outside App Lock; it is replaced once by
// _rotateLegacyIdentity (peers see one key change).
const _ID_PURPOSE = 'e2e-identity';
export const KEY_ROTATION_NOTICE = 'proxion_key_rotation_notice';
const _isLegacyRecord = rec => !!rec && rec.sealed === undefined && !!rec.x25519Priv && !!rec.stateKey && typeof rec.x25519Pub === 'string';

async function _sealedIdentityRecord(sealer, xSeed, stateRaw, recKey) {
    return { v: 3, sealed: await sealer.seal({ x25519: b64uEnc(xSeed), state: b64uEnc(stateRaw) }, _ID_PURPOSE, recKey) };
}
async function _openIdentityRecord(record, recKey) {
    if (!_sealer) throw new E2EDecryptError('E2E state locked');
    const inner = await _sealer.open(record.sealed, _ID_PURPOSE, recKey);
    if (!inner || typeof inner.x25519 !== 'string' || typeof inner.state !== 'string') throw new E2EDecryptError('E2E identity unreadable');
    const xSeed = b64uDec(inner.x25519), stateRaw = b64uDec(inner.state);
    try {
        const { priv, pub } = await x25519FromSeed(xSeed);
        return { x25519Priv: priv, x25519Pub: pub, stateKey: await aesFromRaw(stateRaw) };
    } finally { xSeed.fill(0); stateRaw.fill(0); }
}

// Re-encrypts one inner { iv, ct } seed record or { nonce, ct } state blob from one state key to another.
async function _reencryptBytes(ivB64u, ctB64u, fromKey, toKey) {
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64uDec(ivB64u) }, fromKey, b64uDec(ctB64u)));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, toKey, plain));
    plain.fill(0);
    return { iv: b64uEnc(iv), ct: b64uEnc(ct) };
}

// Replaces a non-extractable identity with seed-held keys, once. The post-quantum
// seeds keep their values (re-encrypted under the new state key), and so do this
// account's local ratchet sessions; only the X25519 key, and with it the
// published x25519-pub.json, changes. Returns the new identity, or the record
// another tab stored first.
async function _rotateLegacyIdentity(old, keyId, context) {
    const xSeed = newSeed(), stateRaw = newSeed();
    const next = await _sealedIdentityRecord(_sealer, xSeed, stateRaw, keyId);
    const fresh = { ...(await x25519FromSeed(xSeed)), stateKey: await aesFromRaw(stateRaw) };
    xSeed.fill(0); stateRaw.fill(0);
    const identity = { x25519Priv: fresh.priv, x25519Pub: fresh.pub, stateKey: fresh.stateKey };
    context.assert();
    // Post-quantum seed records, re-encrypted for the same transaction.
    const seedUpdates = [];
    for (const recKey of [keyId + '::xwing', keyId + '::mldsa']) {
        const record = await _idbGetKeys(recKey);
        if (!record) continue;
        let inner = record;
        if (record.sealed !== undefined) inner = await _sealer.open(record.sealed, 'e2e-seed', recKey);
        if (!inner?.iv || !inner?.ct) continue;
        let moved;
        try { moved = await _reencryptBytes(inner.iv, inner.ct, old.stateKey, identity.stateKey); } catch { continue; }
        seedUpdates.push({ recKey, value: { v: 2, sealed: await _sealer.seal({ v: 1, ...moved }, 'e2e-seed', recKey) } });
    }
    // Local ratchet sessions and send jobs of this account.
    const suffix = context.webId ? '::' + context.webId : '';
    const scoped = (key, prefix) => key?.startsWith(prefix) && (suffix ? key.endsWith(suffix) : !key.includes('::'));
    const stateUpdates = [];
    for (const key of Array.from({ length: appStorage.length }, (_, i) => appStorage.key(i))) {
        let purpose;
        if (scoped(key, 'proxion_e2e_state_')) purpose = 'e2e-state';
        else if (scoped(key, _SEND_JOB_PREFIX)) purpose = 'e2e-send-job';
        else continue;
        const prefix = purpose === 'e2e-state' ? 'proxion_e2e_state_' : _SEND_JOB_PREFIX;
        const id = key.slice(prefix.length, suffix ? -suffix.length : undefined);
        const val = appStorage.getItem(key);
        try {
            const raw = isSealedRecord(val) ? await _sealer.open(val, purpose, id) : val;
            const { nonce, ct } = JSON.parse(raw);
            const moved = await _reencryptBytes(nonce, ct, old.stateKey, identity.stateKey);
            stateUpdates.push({ key, prev: val, next: await _sealer.seal(JSON.stringify({ nonce: moved.iv, ct: moved.ct }), purpose, id) });
        } catch { /* unreadable already: left as it is */ }
    }
    context.assert();
    const db = await _openKeyDb();
    const stored = await new Promise((resolve, reject) => {
        const tx = db.transaction(_KEY_STORE, 'readwrite'), store = tx.objectStore(_KEY_STORE);
        let result = null;
        const r = store.get(keyId);
        r.onsuccess = () => {
            result = r.result || null;
            if (!_isLegacyRecord(result) || result.x25519Pub !== old.x25519Pub) return;
            store.put(next, keyId);
            for (const { recKey, value } of seedUpdates) store.put(value, recKey);
            result = next;
        };
        tx.oncomplete = () => resolve(result);
        tx.onabort = tx.onerror = () => reject(tx.error || Error('Key storage failed'));
    });
    if (stored !== next) {
        if (stored?.sealed !== undefined) return _openIdentityRecord(stored, keyId);
        return old;
    }
    for (const { key, prev, next: value } of stateUpdates) if (appStorage.getItem(key) === prev) appStorage.setItem(key, value);
    appStorage.setItem(KEY_ROTATION_NOTICE, '1');
    await appStorage.flush();
    return identity;
}

// Opens a stored identity record: seed-held, or legacy (replaced once while App Lock is open).
async function _materializeIdentity(record, keyId, context) {
    if (record?.sealed !== undefined) return _openIdentityRecord(record, keyId);
    if (_isLegacyRecord(record) && _sealer) return _rotateLegacyIdentity(record, keyId, context);
    return record;
}

/**
 * The raw private keys a key backup needs (base64url), read fresh from storage:
 * { ed25519_seed, x25519_priv, xwing_seed, mldsa87_seed }. A key that is not
 * seed-held, or missing, is null. Needs App Lock open. Read by key-backup-ui.js.
 */
export async function exportRecoverableKeys() {
    if (!_sealer) throw new E2EDecryptError('E2E state locked');
    const context = _cryptoContext();
    await _ready(context);
    const keyId = context.webId ? _LEGACY_ID + '::' + context.webId : _LEGACY_ID;
    const out = { ed25519_seed: null, x25519_priv: null, xwing_seed: null, mldsa87_seed: null };
    const ed = await exportIdentitySeed({ sealer: _sealer }).catch(() => null);
    if (ed) { out.ed25519_seed = b64uEnc(ed); ed.fill(0); }
    const record = await _idbGetKeys(keyId);
    if (record?.sealed !== undefined) {
        const inner = await _sealer.open(record.sealed, _ID_PURPOSE, keyId);
        if (typeof inner?.x25519 === 'string') out.x25519_priv = inner.x25519;
    }
    const seedOf = async recKey => {
        const rec = await _idbGetKeys(recKey);
        if (!rec || !_stateEncKey) return null;
        const inner = rec.sealed !== undefined ? await _sealer.open(rec.sealed, 'e2e-seed', recKey) : rec;
        if (!inner?.iv || !inner?.ct) return null;
        const seed = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64uDec(inner.iv) }, _stateEncKey, b64uDec(inner.ct)));
        const text = b64uEnc(seed); seed.fill(0);
        return text;
    };
    out.xwing_seed = await seedOf(keyId + '::xwing').catch(() => null);
    out.mldsa87_seed = await seedOf(keyId + '::mldsa').catch(() => null);
    context.assert();
    return out;
}

// ── Key epoch and restore (docs/KEY_BACKUP.md, restore rules) ───────────────
// x25519-pub.json carries `epoch`. A restore publishes a higher one, so a
// contact can tell a fresh session start after a restore from a stale replay,
// and a device still holding the same keys can see that they were restored
// elsewhere (it then stops publishing key documents: see mayPublishKeys).
const _KEY_EPOCH = 'proxion_e2e_key_epoch';
const _PEER_EPOCH = 'proxion_e2e_peer_epoch_';
const _PEER_PREV = 'proxion_e2e_peer_prev_';   // a contact's key before its last change
const _MAX_EPOCH = 2 ** 31;
const _epochOf = v => (Number.isSafeInteger(v) && v >= 0 && v <= _MAX_EPOCH ? v : null);
const _storedEpoch = name => {
    const v = appStorage.getItem(name);
    return typeof v === 'string' && /^\d{1,10}$/.test(v) ? _epochOf(Number(v)) : null;
};
let _publishedEpoch = null;   // { epoch, ours } last read from this account's x25519-pub.json
// The WebID whose identity this browser generated at this init and has not yet
// compared with the published key document.
let _freshIdentity = undefined;

/** This account's key epoch in this browser (0 until a restore). */
export function keyEpoch() { _syncRuntime(); return _storedEpoch(e2eScopedKey(_KEY_EPOCH)) ?? 0; }

/**
 * The epoch this browser holds and the one last read from the published key
 * document. `ahead` is true when the published document has a higher epoch:
 * this browser's own key there means the keys were restored on another device;
 * another key (`replaced`) means another device replaced them.
 */
export function keyEpochStatus() {
    const local = keyEpoch(), published = _publishedEpoch;
    const ahead = !!published && published.epoch > local;
    return { local, published: published ? published.epoch : null, ahead, replaced: ahead && !published.ours };
}

// Notified with keyEpochStatus() whenever `ahead` changes (the restored-elsewhere notice).
const _epochListeners = new Set();
export function onKeyEpochStatus(fn) { _epochListeners.add(fn); return () => _epochListeners.delete(fn); }
let _lastAhead = false;
function _setPublishedEpoch(next) {
    _publishedEpoch = next;
    const status = keyEpochStatus();
    if (status.ahead === _lastAhead) return;
    _lastAhead = status.ahead;
    _epochListeners.forEach(fn => { try { fn(status); } catch { /* UI only */ } });
}

let _epochRead = null;   // the in-flight read of this account's x25519-pub.json
// One GET, no writes. A missing document clears what was known; a failed read
// keeps it, so a device known to be behind stays behind while the pod is away.
async function _readPublishedEpoch(context) {
    const root = typeof podStorageRoot === 'function' ? podStorageRoot() : null;
    if (!root || !solidSession?.info?.isLoggedIn || !_myPubB64u) return;
    let got = null, doc = null;
    try {
        got = await solidSession.fetch(root + 'proxion/identity/x25519-pub.json', { cache: 'no-store' });
        if (got?.ok) doc = await got.json();
    } catch { return; }
    context.assert();
    const fresh = _freshIdentity === context.webId;
    if (fresh && (got?.ok || got?.status === 404)) _freshIdentity = undefined;
    if (got?.status === 404) { _setPublishedEpoch(null); return; }
    if (!got?.ok) return;
    const read = doc && typeof doc === 'object' && typeof doc.pub === 'string'
        ? { epoch: _epochOf(doc.epoch) ?? 0, ours: doc.pub === _myPubB64u } : null;
    // Keys made just now take the published epoch, so they are not behind keys
    // replaced elsewhere earlier (and not ahead of them either).
    if (fresh && read && !read.ours && read.epoch > keyEpoch()) appStorage.setItem(e2eScopedKey(_KEY_EPOCH), String(read.epoch));
    _setPublishedEpoch(read);
}
// Joins a read under way for the same context; a read for an older one is not
// trusted (it stops at its own context check without recording anything).
function _readEpochOnce(context) {
    if (_epochRead?.generation !== context.generation) {
        const run = _readPublishedEpoch(context).catch(() => {}).finally(() => { if (_epochRead?.run === run) _epochRead = null; });
        _epochRead = { run, generation: context.generation };
    }
    return _epochRead.run;
}

/**
 * Reads the published key epoch again (one GET, no writes) and returns
 * keyEpochStatus(). Does nothing before the keys are loaded.
 */
export async function refreshKeyEpochStatus() {
    const context = _cryptoContext();
    if (_initDone && context.current()) await _readEpochOnce(context);
    return keyEpochStatus();
}

/**
 * False while this account's keys are published with a higher epoch than this
 * browser holds (restored on another device). Every write of a key document
 * (x25519-pub.json, signer.json) asks this first; it waits for keys that are
 * loading and a read that is under way, and reads once when nothing is known yet.
 */
export async function mayPublishKeys() {
    let context = _cryptoContext();
    // Keys still loading: wait, so the comparison has this browser's key.
    if (!_initDone && _initPromise) { await _initPromise.catch(() => {}); context = _cryptoContext(); }
    if (_initDone && context.current() && (_epochRead || _publishedEpoch === null)) await _readEpochOnce(context);
    return !keyEpochStatus().ahead;
}

const _peerEpoch = peerId => _storedEpoch(e2eScopedKey(_PEER_EPOCH + peerId)) ?? 0;
// Sessions remember the contact's key epoch when they start (see _crossedInitDecrypt).
const _withPeerEpoch = (state, peerId) => { const e = _peerEpoch(peerId); if (e) state.peerEpoch = e; return state; };
// The contact's long-term key a session was made with (`peerKey`). A session
// from before that field was recorded counts as made with the key cached before
// the contact's last key change, if there was one, else with the key cached now.
const _sessionPeerKey = (state, peerId) => typeof state.peerKey === 'string' ? state.peerKey
    : appStorage.getItem(e2eScopedKey(_PEER_PREV + peerId)) || _peerPub(peerId);

/**
 * True when this browser holds E2E keys for the signed-in account (or cannot
 * tell). Creates nothing. Used before init to offer a restore.
 */
export async function hasLocalAccountKeys() {
    const context = _cryptoContext();
    if (!context.webId) return true;
    const keyId = _LEGACY_ID + '::' + context.webId;
    if (appStorage.getItem('proxion_e2e_x25519_priv_jwk::' + context.webId)) return true;
    try {
        if (await _idbGetKeys(keyId)) return true;
        // An unclaimed legacy identity would become this account's at init.
        const owner = _legacyClaimant();
        return (!owner || owner === context.webId) && !!(await _loadLegacyIdentity());
    } catch { return true; }
}

// ── Retired X-Wing keys ──────────────────────────────────────────────────────
// After keys are replaced or an older backup is restored, room key files in the
// pod are still wrapped to the X-Wing key used before. Its seed is kept (sealed
// like the current one, at most _MAX_RETIRED_XWING) only to open those wraps.
const _RETIRED_XWING = '::xwing-retired';
const _MAX_RETIRED_XWING = 8;
let _retiredXwing = null;   // loaded retired keys ({ decapsulate, release }), or null until needed
function _dropRetiredXwing() { for (const key of _retiredXwing || []) key.release?.(); _retiredXwing = null; }
const _sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
async function _openSeedRecord(recKey) {
    const rec = await _idbGetKeys(recKey);
    if (!rec || !_stateEncKey) return null;
    const inner = rec.sealed !== undefined ? (_sealer ? await _sealer.open(rec.sealed, 'e2e-seed', recKey) : null) : rec;
    if (!inner?.iv || !inner?.ct) return null;
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64uDec(inner.iv) }, _stateEncKey, b64uDec(inner.ct)));
}
async function _currentXwingSeed(keyId) {
    const seed = await _openSeedRecord(keyId + '::xwing');
    return seed?.length === MLKEM1024_P384.seed ? seed : null;
}
async function _retiredXwingSeeds(keyId) {
    const bytes = await _openSeedRecord(keyId + _RETIRED_XWING);
    if (!bytes || bytes.length % MLKEM1024_P384.seed) return [];
    const out = [];
    for (let i = 0; i < bytes.length && out.length < _MAX_RETIRED_XWING; i += MLKEM1024_P384.seed) out.push(bytes.slice(i, i + MLKEM1024_P384.seed));
    bytes.fill(0);
    return out;
}
async function _loadRetiredXwing(context) {
    if (_retiredXwing) return _retiredXwing;
    const keyId = context.webId ? _LEGACY_ID + '::' + context.webId : _LEGACY_ID;
    const loaded = [];
    for (const seed of await _retiredXwingSeeds(keyId).catch(() => [])) {
        try { loaded.push(await _loadPqKey(seed, loadKem, context)); } catch { seed.fill(0); }
    }
    if (!context.current()) { for (const key of loaded) key.release?.(); return []; }
    _retiredXwing = loaded;
    return loaded;
}

/**
 * The replaced X-Wing seeds this browser keeps (b64u, newest first, at most 8),
 * for the `browser-retired-xwing` section of a key backup, so a restore still
 * opens room key files wrapped to them. Needs App Lock open.
 */
export async function exportRetiredXwingSeeds() {
    if (!_sealer) throw new E2EDecryptError('E2E state locked');
    const context = _cryptoContext();
    await _ready(context);
    const keyId = context.webId ? _LEGACY_ID + '::' + context.webId : _LEGACY_ID;
    const seeds = await _retiredXwingSeeds(keyId).catch(() => []);
    context.assert();
    const out = seeds.map(seed => b64uEnc(seed));
    for (const seed of seeds) seed.fill(0);
    return out;
}

/**
 * Fresh account keys for "Replace my keys" (docs/KEY_BACKUP.md): new random
 * seeds, as at first run, in the shape importRecoveredKeys takes.
 */
export function newAccountKeys() {
    const out = {};
    for (const name of ['ed25519_seed', 'x25519_priv', 'xwing_seed', 'mldsa87_seed']) {
        const seed = newSeed();
        out[name] = b64uEnc(seed);
        seed.fill(0);
    }
    return out;
}

/**
 * Replaces this account's E2E keys with ones from a key backup: the X25519 DM
 * key and the post-quantum seeds are stored sealed under App Lock, with a new
 * state key. Ratchet sessions and DM send jobs of this account are dropped
 * (they were sealed under the old state key, and a backup never carries them),
 * so every contact gets a new session. Old pod state blobs no longer decrypt
 * and are ignored. `epoch` is published at the next init. `retiredXwing` are
 * earlier X-Wing seeds from the backup (b64u), kept like this browser's own.
 */
export async function importRecoveredKeys(keys, { epoch, retiredXwing = [] }) {
    if (!_sealer) throw new E2EDecryptError('E2E state locked');
    const context = _cryptoContext();
    if (!context.webId) throw new E2EContextError();
    if (_epochOf(epoch) === null) throw new TypeError('Bad key epoch');
    const x = unb64uStrict(keys?.x25519_priv, 32);
    const xw = unb64uStrict(keys?.xwing_seed, MLKEM1024_P384.seed);
    const ml = unb64uStrict(keys?.mldsa87_seed, MLDSA87.seed);
    if (!x || !xw || !ml) throw new TypeError('Bad restored keys');
    const keyId = _LEGACY_ID + '::' + context.webId;
    const stateRaw = newSeed();
    const records = [];
    // X-Wing seeds this account used before, kept to open room key files wrapped
    // to them (see openRoomKeyWrap): the current one joins them when it changes.
    const retired = await _retiredXwingSeeds(keyId).catch(() => []);
    // The backup's earlier seeds come right after the one this browser used last.
    const fromBackup = (Array.isArray(retiredXwing) ? retiredXwing : []).slice(0, _MAX_RETIRED_XWING)
        .map(seed => unb64uStrict(seed, MLKEM1024_P384.seed)).filter(Boolean);
    retired.unshift(...fromBackup);
    const current = await _currentXwingSeed(keyId).catch(() => null);
    if (current) retired.unshift(current);
    try {
        records.push([keyId, await _sealedIdentityRecord(_sealer, x, stateRaw, keyId)]);
        const stateKey = await aesFromRaw(stateRaw);
        const keep = [];
        for (const seed of retired) {
            if (keep.length < _MAX_RETIRED_XWING && !keep.some(k => _sameBytes(k, seed)) && !_sameBytes(seed, xw)) keep.push(seed);
        }
        const retiredBytes = new Uint8Array(keep.length * MLKEM1024_P384.seed);
        keep.forEach((seed, i) => retiredBytes.set(seed, i * MLKEM1024_P384.seed));
        const seeds = [[keyId + '::xwing', xw], [keyId + '::mldsa', ml], ...(keep.length ? [[keyId + _RETIRED_XWING, retiredBytes]] : [])];
        for (const [recKey, seed] of seeds) {
            const iv = crypto.getRandomValues(new Uint8Array(12));
            const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, stateKey, seed));
            records.push([recKey, { v: 2, sealed: await _sealer.seal({ v: 1, iv: b64uEnc(iv), ct: b64uEnc(ct) }, 'e2e-seed', recKey) }]);
        }
        retiredBytes.fill(0);
    } finally { x.fill(0); xw.fill(0); ml.fill(0); stateRaw.fill(0); for (const seed of retired) seed.fill(0); }
    context.assert();
    const db = await _openKeyDb();
    await new Promise((resolve, reject) => {
        const tx = db.transaction(_KEY_STORE, 'readwrite'), store = tx.objectStore(_KEY_STORE);
        // A retired list sealed under the old state key would no longer open.
        if (!records.some(([recKey]) => recKey === keyId + _RETIRED_XWING)) store.delete(keyId + _RETIRED_XWING);
        for (const [recKey, value] of records) store.put(value, recKey);
        tx.oncomplete = () => resolve();
        tx.onabort = tx.onerror = () => reject(tx.error || Error('Key storage failed'));
    });
    const suffix = '::' + context.webId;
    for (const key of Array.from({ length: appStorage.length }, (_, i) => appStorage.key(i))) {
        if (key?.endsWith(suffix) && (key.startsWith('proxion_e2e_state_') || key.startsWith(_SEND_JOB_PREFIX))) appStorage.removeItem(key);
    }
    appStorage.removeItem('proxion_e2e_x25519_priv_jwk' + suffix);
    appStorage.removeItem('proxion_e2e_x25519_pub_b64u' + suffix);
    appStorage.setItem(_KEY_EPOCH + suffix, String(epoch));
    await appStorage.flush?.();
    // Forget what is loaded; the next initE2E opens the restored keys.
    _myPrivKey = _myPubB64u = _stateEncKey = null; _dropPqKeys();
    for (const k in _stateCache) delete _stateCache[k];
    _initDone = false; _initPromise = null; e2eSupported = false; _setPublishedEpoch(null);
    _runtimeGeneration++;
}

/**
 * Peer keys and verification marks from a key backup. A contact whose key this
 * browser already knows as a different one keeps the key it has (the backup's
 * is older). Returns how many were taken.
 */
export function importPeerKeys(peers, limit = 2000) {
    if (!_currentWebId() || !peers || typeof peers !== 'object' || Array.isArray(peers)) return 0;
    let taken = 0;
    for (const [peerId, p] of Object.entries(peers).slice(0, limit)) {
        if (!peerId || peerId.length > 2048 || peerId.includes('::') || /[\s\u0000-\u001f]/.test(peerId)) continue;
        if (!p || typeof p !== 'object' || !unb64uStrict(p.x25519, 32)) continue;
        const prev = _peerPub(peerId);
        if (prev && prev !== p.x25519) continue;
        appStorage.setItem(e2eScopedKey('proxion_e2e_peer_pub_' + peerId), p.x25519);
        if (typeof p.xwing === 'string' && unb64uStrict(p.xwing, MLKEM1024_P384.publicKey)) cachePeerXwing(peerId, p.xwing);
        if (p.verified === true) appStorage.setItem(e2eScopedKey('proxion_e2e_verified_' + peerId), p.x25519);
        if (!prev) _peerPubListeners.forEach(fn => { try { fn(peerId); } catch { /* ignore */ } });
        taken++;
    }
    return taken;
}

// Generate a fresh identity + state key record: seed-held under App Lock when
// it is open, else (unit tests without a lock) non-extractable CryptoKeys.
async function _genIdentity(recKey) {
    if (_sealer && recKey) return _sealedIdentityRecord(_sealer, newSeed(), newSeed(), recKey);
    const kp = await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits']);
    const pubJwk = await crypto.subtle.exportKey('jwk', kp.publicKey);   // public export is allowed
    const stateKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    return { x25519Priv: kp.privateKey, x25519Pub: pubJwk.x, stateKey };
}

// Load the ancient pre-IndexedDB localStorage JWK identity (R110 and earlier), if
// present, deriving the state key at its EXISTING value so stored state decrypts.
// Returns a record or null.
async function _identityFromLsJwk(suffix = '') {
    const savedJwk = appStorage.getItem('proxion_e2e_x25519_priv_jwk' + suffix);
    const savedPub = appStorage.getItem('proxion_e2e_x25519_pub_b64u' + suffix);
    if (!savedJwk || !savedPub) return null;
    try {
        const jwk = JSON.parse(savedJwk);
        const priv = await crypto.subtle.importKey('jwk', jwk, { name: 'X25519' }, false, ['deriveBits']);
        const raw = await hkdf(b64uDec(jwk.d), 'proxion-e2e-state-v1', '', 256);
        const stateKey = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
        return { x25519Priv: priv, x25519Pub: savedPub, stateKey };
    } catch { return null; }
}

// The pre-existing legacy identity (IndexedDB 'self' first, then the ancient
// localStorage JWK), for the first account to claim. Never mutates the source.
async function _loadLegacyIdentity() {
    const rec = await _idbGetKeys(_LEGACY_ID);
    if (rec && rec.x25519Priv && rec.stateKey && rec.x25519Pub) return rec;
    return _identityFromLsJwk();
}

// ── Encoding helpers (exported for tests) ─────────────────────────────────────
export function b64uEnc(bytes) {
    return btoa(String.fromCharCode(...bytes))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64uDec(s) {
    s = s.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}

// ── Crypto primitives (exported for unit tests) ───────────────────────────────

export const RATCHET_V1 = 1;
export const RATCHET_V2 = 2;
const _stateHash = state => (state?.v === RATCHET_V2 ? 'SHA-384' : 'SHA-256');

export async function hmac(keyBytes, data, hash = 'SHA-256') {
    const k = await crypto.subtle.importKey(
        'raw', keyBytes, { name: 'HMAC', hash }, false, ['sign']);
    return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}

export async function hkdf(ikm, salt, info, bits, hash = 'SHA-256') {
    const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
    return new Uint8Array(await crypto.subtle.deriveBits(
        { name: 'HKDF', hash,
          salt: _ENC.encode(salt), info: _ENC.encode(info) },
        k, bits));
}

// Advance the symmetric chain ratchet one step.
// Returns { msgKey: Uint8Array, nextKey: Uint8Array }.
export async function advanceChain(chainKeyBytes, hash = 'SHA-256') {
    const msgKey  = (await hmac(chainKeyBytes, new Uint8Array([0x01]), hash)).slice(0, 32);
    const nextKey = (await hmac(chainKeyBytes, new Uint8Array([0x02]), hash)).slice(0, 32);
    return { msgKey, nextKey };
}

// ── Phase 2: DH ratchet key derivation ───────────────────────────────────────
//
// KDF_RK(rootKey, dhBits) → { newRootKey, chainKey }
//   HKDF(ikm=dhBits, salt=rootKey, info='ratchet') → 64 bytes
//   new root key = first 32 bytes; new chain key = last 32 bytes.
//
export async function kdfRk(rootKey, dhBits, hash = 'SHA-256') {
    const k = await crypto.subtle.importKey('raw', dhBits, 'HKDF', false, ['deriveBits']);
    const out = new Uint8Array(await crypto.subtle.deriveBits(
        { name: 'HKDF', hash,
          salt: new Uint8Array(rootKey),
          info: _ENC.encode('ratchet') },
        k, 512));
    return { newRootKey: out.slice(0, 32), chainKey: out.slice(32) };
}

async function _aesKey(raw) {
    const keyBytes = raw.length > 32 ? raw.slice(0, 32) : raw;
    return crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

// ── Safety number ─────────────────────────────────────────────────────────────
//
// SHA-256(sort([myPub, peerPub]).join('|')) → 6 groups of 5 decimal digits.
// Symmetric: safetyNumber(a, b) === safetyNumber(b, a).
//
export async function safetyNumber(myPubB64u, peerPubB64u) {
    const sorted = [myPubB64u, peerPubB64u].sort();
    const digest = new Uint8Array(await crypto.subtle.digest(
        'SHA-256', _ENC.encode(sorted[0] + '|' + sorted[1])));
    const groups = [];
    for (let i = 0; i < 6; i++) {
        const v = ((digest[i * 4] << 24) | (digest[i * 4 + 1] << 16) |
                   (digest[i * 4 + 2] << 8) | digest[i * 4 + 3]) >>> 0;
        groups.push(String(v % 100000).padStart(5, '0'));
    }
    return groups.join(' ');
}

// ── Init ──────────────────────────────────────────────────────────────────────

export async function initE2E() {
    const context = _cryptoContext();
    context.assert();
    if (_initDone) return;
    if (!_initPromise) {
        _initPromise = _doInit(context).catch(err => {
            if (err instanceof E2EContextError) throw err;
            console.warn('[e2e] init failed, E2E disabled:', err);
        });
    }
    return _initPromise;
}

async function _fallbackIdentity(context) {
    const suffix = context.webId ? '::' + context.webId : '';
    const privKey = 'proxion_e2e_x25519_priv_jwk' + suffix;
    const pubKey = 'proxion_e2e_x25519_pub_b64u' + suffix;
    context.assert();
    // Claim legacy synchronously before any crypto await. Other accounts must
    // create their own scoped key, including when IndexedDB is unavailable.
    if (context.webId && !appStorage.getItem(privKey)
            && (!_legacyClaimant() || _legacyClaimant() === context.webId)) {
        const priv = appStorage.getItem('proxion_e2e_x25519_priv_jwk');
        const pub = appStorage.getItem('proxion_e2e_x25519_pub_b64u');
        if (priv && pub) {
            _setLegacyClaimant(context.webId);
            appStorage.setItem(privKey, priv); appStorage.setItem(pubKey, pub);
            _migrateLegacyLsCaches(context.webId);
        }
    }
    let jwk = null, pub = appStorage.getItem(pubKey);
    try { jwk = JSON.parse(appStorage.getItem(privKey)); } catch { /* missing legacy key */ }
    if (!jwk || !pub) {
        const pair = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
        jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
        pub = (await crypto.subtle.exportKey('jwk', pair.publicKey)).x;
        context.assert();
        // A parallel initializer may already have committed this same identity.
        if (appStorage.getItem(privKey) && appStorage.getItem(pubKey)) {
            jwk = JSON.parse(appStorage.getItem(privKey)); pub = appStorage.getItem(pubKey);
        } else {
            appStorage.setItem(privKey, JSON.stringify(jwk)); appStorage.setItem(pubKey, pub);
        }
    }
    const priv = await crypto.subtle.importKey('jwk', jwk, { name: 'X25519' }, false, ['deriveBits']);
    const raw = await hkdf(b64uDec(jwk.d), 'proxion-e2e-state-v1', '', 256);
    const stateKey = await _aesKey(raw);
    context.assert();
    return { x25519Priv: priv, x25519Pub: pub, stateKey };
}

async function _doInit(context) {
    const keyId = context.webId ? _LEGACY_ID + '::' + context.webId : _LEGACY_ID;
    let identity;
    try {
        identity = await _idbGetKeys(keyId);
        context.assert();
        const created = !identity;
        if (!identity) {
            const legacy = context.webId ? await _loadLegacyIdentity() : await _identityFromLsJwk();
            context.assert();
            // Account-scoped fallback keys must migrate into IndexedDB too when
            // storage becomes available again; never rotate a returning user.
            const scoped = context.webId ? await _identityFromLsJwk('::' + context.webId) : null;
            const generated = scoped || (!context.webId && legacy) ? null : await _genIdentity(keyId);
            const candidate = generated || scoped || legacy;
            context.assert();
            const saved = await _idbEnsureKeys(candidate, keyId, scoped ? null : legacy, context);
            context.assert();
            identity = saved.record;
            if (generated && identity === generated && context.webId) _freshIdentity = context.webId;
            if (context.webId && saved.claimant === context.webId) {
                _setLegacyClaimant(context.webId); _migrateLegacyLsCaches(context.webId);
            }
        }
        identity = await _materializeIdentity(identity, keyId, context);
        if (created && !context.webId) {
            appStorage.removeItem('proxion_e2e_x25519_priv_jwk');
            appStorage.setItem('proxion_e2e_x25519_pub_b64u', identity.x25519Pub);
        }
    } catch (err) {
        context.assert(); // cancellation is never a reason to use legacy keys
        if (err instanceof E2EContextError) throw err;
        // A locked or unreadable seed-held identity is not replaced by a fallback key.
        if (err instanceof E2EDecryptError) throw err;
        identity = await _fallbackIdentity(context);
    }
    context.assert();
    _myPrivKey = identity.x25519Priv; _myPubB64u = identity.x25519Pub; _stateEncKey = identity.stateKey;
    try { await _loadXwing(keyId, context); } catch (err) { if (err instanceof E2EContextError) throw err; _dropPqKeys(); }
    context.assert();
    _initDone = true; e2eSupported = true;
    _publishPubToPod(context).catch(() => {});
}

// Post-quantum seeds (X-Wing, ML-DSA) are created once per device, atomically
// like the X25519 identity, and stored encrypted under the state key.
async function _loadSealedSeed(recKey, length, context) {
    if (_sealRequired && !_sealer) throw new E2EDecryptError('E2E state locked');
    const sealed = async seed => {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const inner = { v: 1, iv: b64uEnc(iv), ct: b64uEnc(new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, _stateEncKey, seed))) };
        return _sealer ? { v: 2, sealed: await _sealer.seal(inner, 'e2e-seed', recKey) } : inner;
    };
    let record = await _idbGetKeys(recKey);
    context.assert();
    if (!record) {
        const candidate = await sealed(crypto.getRandomValues(new Uint8Array(length)));
        const db = await _openKeyDb();
        context.assert();
        record = await new Promise((resolve, reject) => {
            const tx = db.transaction(_KEY_STORE, 'readwrite'), store = tx.objectStore(_KEY_STORE);
            let result;
            const read = store.get(recKey);
            read.onsuccess = () => { result = read.result; if (!result) { result = candidate; store.put(candidate, recKey); } };
            tx.oncomplete = () => resolve(result);
            tx.onabort = tx.onerror = () => reject(tx.error || Error('Key storage failed'));
        });
        context.assert();
    }
    let inner = record;
    if (record.sealed !== undefined) {
        if (!_sealer) throw new E2EDecryptError('E2E state locked');
        inner = await _sealer.open(record.sealed, 'e2e-seed', recKey);
        if (!inner || !inner.iv || !inner.ct) throw new E2EDecryptError('E2E seed unreadable');
    }
    const seed = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64uDec(inner.iv) }, _stateEncKey, b64uDec(inner.ct)));
    context.assert();
    return seed;
}
// Loads a seed into pq-wasm.js and wipes this copy; a key loaded for a context
// that has since changed is released again.
async function _loadPqKey(seed, load, context) {
    let key;
    try {
        if (_pqLockState) throw new E2EDecryptError('E2E state locked');
        key = await load(seed);
    } finally { seed.fill(0); }
    try {
        context.assert();
        if (_pqLockState) throw new E2EDecryptError('E2E state locked');
    } catch (err) { key.release(); throw err; }
    return key;
}
async function _loadXwing(keyId, context) {
    const kem = await _loadPqKey(await _loadSealedSeed(keyId + '::xwing', MLKEM1024_P384.seed, context), loadKem, context);
    // The public keys stay readable while the keys reload after an unlock.
    _myXwing?.release();
    _myXwing = kem;
    _myXwingPubB64u = b64uEnc(kem.publicKey);
    try {
        const signer = await _loadPqKey(await _loadSealedSeed(keyId + '::mldsa', MLDSA87.seed, context), loadSigner, context);
        _myMldsa?.signer?.release();
        _myMldsa = { signer, pub: b64uEnc(signer.publicKey) };
    } catch (err) { if (err instanceof E2EContextError) throw err; _myMldsa = null; }
}

// ML-DSA-87 signatures next to Ed25519 on this device's DM envelopes.
export const DM_SIGNATURE_CONTEXT = 'proxion-dm-envelope-v1';
export function myPqSignerPubB64u() { _syncRuntime(); return _myMldsa?.pub || null; }
// The PQ identity keys after an unlock: they may still be loading.
async function _pqKeysLoaded() {
    if (!_myXwing && _myXwingPubB64u && !_pqLockState) await initE2E().catch(() => {});
}
/**
 * An ML-DSA-87 signature (base64url) over `bytes`, or null without a key.
 * Rejects while locked, or if this device's key cannot be loaded again.
 */
export async function pqSignBytes(bytes, ctx = DM_SIGNATURE_CONTEXT) {
    _syncRuntime();
    if (_myMldsa && !_myMldsa.signer && !_pqLockState) await initE2E();
    if (!_myMldsa) return null;
    if (!_myMldsa.signer) throw Error(_pqLockState ? 'PQ signing key locked' : 'PQ signing key unavailable');
    return b64uEnc(await _myMldsa.signer.sign(bytes, ctx));
}

async function _publishPubToPod(context) {
    context.assert();
    const root = typeof podStorageRoot === 'function' ? podStorageRoot() : null;
    if (!root || !solidSession?.info?.isLoggedIn) return;
    const url = root + 'proxion/identity/x25519-pub.json';
    await _readEpochOnce(context);
    context.assert();
    // Read after the published document: keys made at this init take its epoch.
    const epoch = keyEpoch();
    // These keys were restored on another device, which published a higher
    // epoch: do not take the document back (docs/KEY_BACKUP.md, rule 6).
    if (keyEpochStatus().ahead) return;
    const res = await solidSession.fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: 1, pub: _myPubB64u, ...(_myXwingPubB64u ? { xwing_pub: _myXwingPubB64u } : {}), epoch }),
    });
    if (!context.current() || !res || !res.ok) return;
    _setPublishedEpoch({ epoch, ours: true });
    // A peer must READ this public X25519 key from our pod to discover it without a
    // gateway; give it a public-read ACL so it does not inherit proxion/'s owner-only
    // default and 403 the peer. Public data only (the X25519 public key).
    await podPublishIdentityAcl(url);
}

// ── Peer key management ───────────────────────────────────────────────────────

export function myX25519PubB64u() { _syncRuntime(); return _myPubB64u; }

export function cachePeerPub(peerId, pubB64u) {
    if (!peerId || !pubB64u || typeof pubB64u !== 'string') return;
    const prev = appStorage.getItem(e2eScopedKey('proxion_e2e_peer_pub_' + peerId));
    if (prev && prev !== pubB64u) {
        // The peer's key changed. Any prior "verified" mark applied to the OLD key
        // (its safety number), so it must not carry over to the new one, or the
        // verified badge would lie. Clear it; the user re-verifies the new key.
        try { appStorage.removeItem(e2eScopedKey('proxion_e2e_verified_' + peerId)); } catch { /* ignore */ }
        // A session made before this field existed was made with the key cached
        // before this change (see _sessionPeerKey): the next send starts afresh.
        appStorage.setItem(e2eScopedKey(_PEER_PREV + peerId), prev);
        console.warn('[e2e] peer key changed for', peerId, '- verification cleared');
    }
    appStorage.setItem(e2eScopedKey('proxion_e2e_peer_pub_' + peerId), pubB64u);
    if (prev !== pubB64u) _peerPubListeners.forEach(fn => { try { fn(peerId); } catch { /* ignore */ } });
    if (prev && prev !== pubB64u) _peerKeyChangeListeners.forEach(fn => { try { fn(peerId); } catch { /* ignore */ } });
}

// Notified with the peer id when a contact's known key is replaced by another
// (not when a key is first learned): the contact-side key change warning.
const _peerKeyChangeListeners = new Set();
export function onPeerKeyChanged(fn) { _peerKeyChangeListeners.add(fn); return () => _peerKeyChangeListeners.delete(fn); }

// Notified with the peer id whenever a peer's key is first learned or changes,
// so an open DM can refresh its encryption badge without being reopened.
const _peerPubListeners = new Set();
export function onPeerPubChanged(fn) { _peerPubListeners.add(fn); }

function _peerPub(peerId) {
    return appStorage.getItem(e2eScopedKey('proxion_e2e_peer_pub_' + peerId)) || null;
}

// A peer's X-Wing key from its pod key document. Once a peer has published one,
// it is remembered (sticky): a later pod-delivered first message without the
// post-quantum handshake is refused instead of silently accepted.
export function cachePeerXwing(peerId, xwingB64u) {
    if (!peerId || typeof xwingB64u !== 'string') return false;
    let bytes;
    try { bytes = b64uDec(xwingB64u); } catch { return false; }
    if (bytes.length !== MLKEM1024_P384.publicKey) return false;
    appStorage.setItem(e2eScopedKey('proxion_e2e_peer_xwing_' + peerId), xwingB64u);
    appStorage.setItem(e2eScopedKey('proxion_e2e_peer_pq_' + peerId), '1');
    return true;
}
function _peerXwing(peerId) {
    return appStorage.getItem(e2eScopedKey('proxion_e2e_peer_xwing_' + peerId)) || null;
}
function _peerRequiresPq(peerId) {
    return appStorage.getItem(e2eScopedKey('proxion_e2e_peer_pq_' + peerId)) === '1';
}
export function myXwingPubB64u() { _syncRuntime(); return _myXwingPubB64u; }
/** A peer's published X-Wing key (b64u), as last read from its pod, or null. */
export function peerXwingPub(peerId) { _syncRuntime(); return peerId ? _peerXwing(peerId) : null; }
/**
 * Opens a call-inbox drop sealed to this device's X-Wing key (sealed-drop.js).
 * A drop sealed by a contact who has not yet read the keys published by "Replace
 * my keys" is tried with the replaced keys, as openRoomKeyWrap does.
 */
export async function openSealedDrop(env, to) {
    _syncRuntime();
    const context = _cryptoContext();
    await _pqKeysLoaded();
    const key = _myXwing;
    if (!key) return null;
    const opened = await openDrop(env, { to, decapsulate: kem => key.decapsulate(kem) });
    if (opened || !env) return opened;
    for (const old of await _loadRetiredXwing(context).catch(() => [])) {
        const found = await openDrop(env, { to, decapsulate: kem => old.decapsulate(kem) });
        if (found) return found;
    }
    return null;
}
/** Opens a room epoch-key wrap addressed to this account; the seed never leaves this module. */
export async function openRoomKeyWrap(wrap, { roomId, epoch, device }) {
    const context = _cryptoContext();
    await _pqKeysLoaded();
    const key = _myXwing;
    if (!key) return null;
    const opened = await unwrapRoomKey(wrap, { roomId, epoch, device, decapsulate: kem => key.decapsulate(kem) });
    if (opened || !wrap) return opened;
    // A key file wrapped before this account's keys were replaced.
    for (const old of await _loadRetiredXwing(context).catch(() => [])) {
        const found = await unwrapRoomKey(wrap, { roomId, epoch, device, decapsulate: kem => old.decapsulate(kem) });
        if (found) return found;
    }
    return null;
}

export function isE2EEnabled(peerId) {
    _syncRuntime();
    return e2eSupported && !!_peerPub(peerId);
}

// One verification per contact, over the keys that actually encrypt the DM
// (the safety number from safetyNumber()). It records the contact's key that
// was compared, so if their key changes they read unverified again. A legacy
// "1" was cleared on every key change (cachePeerPub), so it still holds.
export function isPeerVerified(peerId) {
    const pub = peerId ? _peerPub(peerId) : null;
    if (!pub) return false;
    const v = appStorage.getItem(e2eScopedKey('proxion_e2e_verified_' + peerId));
    return v === pub || v === '1';
}

/**
 * Cached peer keys and verification marks of the signed-in account, for a key
 * backup that includes them: { peerId: { x25519, xwing?, verified } }, at most
 * `limit` peers. Values are as cached; the caller checks their encoding.
 */
export function exportPeerKeys(limit = 2000) {
    const webId = _currentWebId();
    if (!webId) return {};
    const prefix = 'proxion_e2e_peer_pub_', suffix = '::' + webId;
    const names = [];
    for (let i = 0; i < appStorage.length; i++) {
        const name = appStorage.key(i);
        if (name && name.startsWith(prefix) && name.endsWith(suffix)) names.push(name);
    }
    const out = {};
    for (const name of names.sort()) {
        if (Object.keys(out).length >= limit) break;
        const peerId = name.slice(prefix.length, -suffix.length);
        const x25519 = peerId && _peerPub(peerId);
        if (!x25519) continue;
        const xwing = _peerXwing(peerId);
        out[peerId] = { x25519, ...(xwing ? { xwing } : {}), verified: isPeerVerified(peerId) };
    }
    return out;
}

export function markPeerVerified(peerId) {
    const pub = peerId ? _peerPub(peerId) : null;
    if (!pub) return false;
    appStorage.setItem(e2eScopedKey('proxion_e2e_verified_' + peerId), pub);
    return true;
}

// via: { fetch, ownRoot, current? } reads through another pod fetch (the desktop client's
// gateway pod bridge, gwpod.js) instead of the Solid session.
export async function fetchAndCachePeerPub(peerId, peerPodRoot, via = null, { fresh = false } = {}) {
    const cryptoContext = _cryptoContext();
    const session = solidSession;
    const webId = _currentWebId();
    const sessionId = session?.info?.sessionId;
    const doFetch = via ? via.fetch : (fresh ? (u) => session.fetch(u, { cache: 'no-store' }) : (u) => session.fetch(u));
    const ownRoot = via ? via.ownRoot : podStorageRoot();
    if (!peerPodRoot || !(via || solidSession?.info?.isLoggedIn)) return false;
    if (!isPeerPodRootAllowed(peerPodRoot, ownRoot)) return false;   // SSRF gate, see ssrf.js
    // Never apply a delayed result to a different account's cache or trust mark.
    const current = () => cryptoContext.current() && solidSession === session && _currentWebId() === webId
        && session?.info?.sessionId === sessionId
        && (via ? (!via.current || via.current())
            : session?.info?.isLoggedIn && podStorageRoot() === ownRoot);
    try {
        if (!current()) return false;
        const res = await doFetch(peerPodRoot + 'proxion/identity/x25519-pub.json');
        if (!current() || !res.ok) return false;
        const data = await res.json();
        if (!current()) return false;
        if (data?.version === 1 && typeof data.pub === 'string') {
            cachePeerPub(peerId, data.pub);
            if (typeof data.xwing_pub === 'string') cachePeerXwing(peerId, data.xwing_pub);
            appStorage.setItem(e2eScopedKey(_PEER_EPOCH + peerId), String(_epochOf(data.epoch) ?? 0));
            // A read through the gateway pod bridge (via) goes to the pod without a cache.
            if (fresh) _peerKeyReadAt.set(e2eScopedKey(peerId), Date.now());
            return true;
        }
    } catch {}
    return false;
}

/**
 * How long a contact's key document read without the cache counts as current
 * before a DM to them reads it again (docs/KEY_BACKUP.md, "Replacing keys").
 * Ten minutes: an active chat costs at most six small GETs an hour per contact
 * and none while nobody writes (no background polling), and a contact who
 * replaced their keys is noticed on the first send at most ten minutes after the
 * last read. Messages sent inside that window go to the old session; the other
 * side shows them as unreadable (E2EStaleSessionError).
 */
export const PEER_KEY_FRESH_MS = 10 * 60 * 1000;
const _peerKeyReadAt = new Map();   // scoped peer id -> time of the last no-store read

/** The next DM to this contact reads their key document first (a delivery failed). */
export function markPeerKeyStale(peerId) { if (peerId) _peerKeyReadAt.delete(e2eScopedKey(peerId)); }

/**
 * Before a DM: reads the contact's x25519-pub.json again, without the cache,
 * when the last such read is older than `maxAgeMs`. A changed key is recorded
 * by cachePeerPub (verification cleared, onPeerKeyChanged), and the next
 * ratchetEncrypt then starts a new session to it. Resolves true when it read,
 * false when the copy was fresh enough or the pod could not be read (the cached
 * key is used then; a send is never held up by an unreachable pod). `via`
 * reads through the desktop client's gateway pod bridge (crossmode.js).
 */
export async function refreshPeerKeyIfStale(peerId, peerPodRoot, { maxAgeMs = PEER_KEY_FRESH_MS, via = null } = {}) {
    if (!peerId || !peerPodRoot) return false;
    const at = _peerKeyReadAt.get(e2eScopedKey(peerId));
    if (at !== undefined && Date.now() - at < maxAgeMs) return false;
    return fetchAndCachePeerPub(peerId, peerPodRoot, via, { fresh: true });
}

/**
 * A contact's key epoch read now from its pod, or null. A restore publishes the
 * same key at a higher epoch. "Replace my keys" publishes a different key at a
 * higher epoch: that key is cached first (cachePeerPub), which is the key
 * change (verification mark cleared, onPeerKeyChanged notified), so an epoch is
 * never returned for a new key the user was not told about.
 */
// `via`: read through the gateway's pod bridge (desktop), as fetchAndCachePeerPub does.
export async function freshPeerKeyEpoch(peerId, peerPodRoot, via = null) {
    const known = peerId ? _peerPub(peerId) : null;
    if (!known || !(await fetchAndCachePeerPub(peerId, peerPodRoot, via, { fresh: true }))) return null;
    const now = _peerPub(peerId);
    if (now !== known && isPeerVerified(peerId)) return null;
    return _peerEpoch(peerId);
}

// ── State persistence (pod-first + localStorage cache) ────────────────────────
//
// State shape (v2 — Phase 2 Double Ratchet):
//   rootKey:          number[]        32-byte current root key
//   myRatchetPrivJwk: object          JWK — current ratchet private key (rotates on send after recv)
//   myRatchetPub:     string          b64u — sent as "ratchet_pub" on every outgoing message
//   theirRatchetPub:  string|null     b64u — last received ratchet pub from peer
//   pendingDhRatchet: boolean         true after recv new ratchet pub; cleared on next send
//   sendChain:        number[]|null   32-byte send chain key
//   sendMsgNum:       number          next message number to send in current chain
//   sendPrevLen:      number          PN — messages sent in previous chain (for peer's skip buffer)
//   recvChain:        number[]|null   32-byte recv chain key
//   recvMsgNum:       number          next expected recv message number in current chain
//   skippedKeys:      { [k]: string } skip buffer keyed "ratchetPub:msgNum" → b64u msgKey
//
//   ver:              number          monotonic save counter; the newest copy wins on load
//
// Phase 1 states (no rootKey) are discarded on load → clean re-init.
//
// Storage: localStorage (written synchronously) plus a pod copy at a per-device
// path, proxion/e2e/<peer>/state-<device>.enc, where <device> is this device's
// X25519 public key: the blob is encrypted under this device's state key, so no
// other device can use it and two devices of one account must not share a path.
// The pre-device path proxion/e2e/<peer>/state.enc is read only as a migration
// source when the per-device copy is missing.

async function _encState(state, purpose = null, id = '') {
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce },
        _stateEncKey,
        _ENC.encode(JSON.stringify(state))));
    const raw = JSON.stringify({ nonce: b64uEnc(nonce), ct: b64uEnc(ct) });
    return purpose && _sealer ? await _sealer.seal(raw, purpose, id) : raw;
}

async function _decState(enc, purpose = null, id = '') {
    let raw = enc;
    if (isSealedRecord(enc)) {
        if (!purpose || !_sealer) throw new E2EDecryptError('E2E state locked');
        raw = await _sealer.open(enc, purpose, id);
        if (typeof raw !== 'string') throw new E2EDecryptError('E2E state unreadable');
    }
    const { nonce, ct } = JSON.parse(raw);
    const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: b64uDec(nonce) },
        _stateEncKey,
        b64uDec(ct));
    return JSON.parse(_DEC.decode(plain));
}

function _statePodUrls(peerId) {
    const root = typeof podStorageRoot === 'function' ? podStorageRoot() : null;
    if (!root || !solidSession?.info?.isLoggedIn || !_myPubB64u) return null;
    const dir = root + 'proxion/e2e/' + encodeURIComponent(peerId) + '/';
    return { device: dir + 'state-' + _myPubB64u + '.enc', legacy: dir + 'state.enc' };
}

// Storage awaits and queued backups must never inherit a replacement account's
// credentials, root or device key. Capture before doing any asynchronous work.
function _stateContext() {
    const cryptoContext = _cryptoContext();
    const session = solidSession;
    const webId = _currentWebId();
    const loggedIn = !!session?.info?.isLoggedIn;
    const sessionId = session?.info?.sessionId;
    const root = podStorageRoot();
    const pub = _myPubB64u, stateKey = _stateEncKey;
    return {
        webId,
        fetch: session?.fetch?.bind(session),
        current: () => cryptoContext.current() && solidSession === session && _currentWebId() === webId
            && !!session?.info?.isLoggedIn === loggedIn && session?.info?.sessionId === sessionId
            && podStorageRoot() === root && _myPubB64u === pub && _stateEncKey === stateKey,
    };
}

// GET + decrypt a pod state copy. null when missing, unreadable, or written by a
// different device (its state key differs, so the GCM tag fails here).
async function _readPodState(url, context) {
    try {
        if (!context.current()) return null;
        const res = await context.fetch(url);
        if (!context.current() || !res || !res.ok) return null;
        const enc = await res.text();
        if (!context.current()) return null;
        const state = await _decState(enc);
        return context.current() ? state : null;
    } catch { return null; }
}

// One in-flight PUT per account/resource; overlapping saves coalesce to the
// latest blob. Another account's resource need not wait on a stalled old PUT.
const _podWrites = {};   // account/resource -> { pending, running }
function _queuePodWrite(peerId, url, enc, context) {
    const key = JSON.stringify([context.webId, peerId, url]);
    const q = _podWrites[key] || (_podWrites[key] = { pending: null, running: null });
    q.pending = { url, enc, context };
    if (q.running) return;
    q.running = Promise.resolve().then(async () => {
        while (q.pending) {
            const job = q.pending;
            q.pending = null;
            if (!job.context.current()) continue;
            try {
                await job.context.fetch(job.url, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: job.enc,
                });
            } catch { /* best effort; appStorage holds the state */ }
        }
        q.running = null;
    });
}

// Test hook: resolves once every queued pod state write has been attempted.
export async function _podStateWritesSettled() {
    for (;;) {
        const running = Object.values(_podWrites).map((q) => q.running).filter(Boolean);
        if (!running.length) return;
        await Promise.all(running);
    }
}

export async function loadRatchetState(peerId) {
    if (_sealRequired && !_sealer) throw new E2EDecryptError('E2E state locked');
    await _ready(_cryptoContext());
    const context = _stateContext();
    if (_stateCache[peerId]) {
        const s = _stateCache[peerId];
        if (!s.rootKey) { delete _stateCache[peerId]; return null; } // Phase 1 migration
        return s;
    }

    // Gather every copy this device can decrypt and keep the newest, so a pod copy
    // whose PUT was lost or is still in flight never rolls the session back (that
    // would reuse message numbers and keys). On a tie localStorage wins.
    let best = null;
    const ls = appStorage.getItem(e2eScopedKey('proxion_e2e_state_' + peerId));
    if (ls) {
        try { best = await _decState(ls, 'e2e-state', peerId); } catch { best = null; }
    }

    if (!context.current()) throw new E2EDecryptError('State context changed');
    const urls = _statePodUrls(peerId);
    let podHasDevice = false;
    if (urls) {
        let pod = await _readPodState(urls.device, context);
        if (!context.current()) throw new E2EDecryptError('State context changed');
        podHasDevice = !!pod;
        if (!pod) pod = await _readPodState(urls.legacy, context);   // pre-device layout
        if (pod && (!best || (pod.ver || 0) > (best.ver || 0))) best = pod;
    }

    if (!context.current()) throw new E2EDecryptError('State context changed');
    if (!best || !best.rootKey) return null; // none, or Phase 1 migration
    // Migrate: the per-device copy is missing (new device layout), write it now.
    if (urls && !podHasDevice && _stateEncKey) {
        try { _queuePodWrite(peerId, urls.device, await _encState(best), context); } catch { /* ignore */ }
    }
    if (!context.current()) throw new E2EDecryptError('State context changed');
    _stateCache[peerId] = best;
    return best;
}

export async function saveRatchetState(peerId, state, { current = () => true } = {}) {
    if (!current()) throw new E2EContextError();
    if (_sealRequired && !_sealer) throw new E2EDecryptError('E2E state locked');
    await _ready(_cryptoContext());
    const context = _stateContext();
    const storageKey = e2eScopedKey('proxion_e2e_state_' + peerId);
    const next = { ...state, ver: (Number.isSafeInteger(state.ver) ? state.ver : 0) + 1 };
    const urls = _statePodUrls(peerId);
    if (!current() || !context.current()) throw new E2EDecryptError('State context changed');
    if (_stateEncKey) {
        const enc = await _encState(next);
        const localEnc = _sealer ? await _sealer.seal(enc, 'e2e-state', peerId) : enc;
        if (!current() || !context.current() || storageKey !== e2eScopedKey('proxion_e2e_state_' + peerId)) {
            throw new E2EDecryptError('Receive context changed');
        }
        // The encrypted recovery copy and spent key advance share this atomic write.
        // A failed write must leave the live session retryable too.
        // The advanced chain is on disk before anything is sent with it.
        await appStorage.setItemDurable(storageKey, localEnc);
        _stateCache[peerId] = next;
        if (urls) _queuePodWrite(peerId, urls.device, enc, context);
    } else {
        _stateCache[peerId] = next;
    }
}

// Recovery entries contain plaintext only inside the existing encrypted state.
// Remove one only after history and a durable exact-envelope receipt were saved.
export function finishDmReceive(peerId, receiveId, current = () => true) {
    return _serialize(peerId, async context => {
        const callerCurrent = current;
        current = () => context.current() && callerCurrent();
        if (!current()) return false;
        const state = await loadRatchetState(peerId);
        if (!current()) return false;
        if (state?.pendingReceives?.[receiveId] === undefined) return true;
        const next = { ...state, pendingReceives: { ...state.pendingReceives } };
        delete next.pendingReceives[receiveId];
        if (state.pendingReceiveData) {
            next.pendingReceiveData = { ...state.pendingReceiveData };
            delete next.pendingReceiveData[receiveId];
        }
        await saveRatchetState(peerId, next, { current });
        return true;
    });
}

// Local recovery needs message metadata when a gateway will not replay a socket
// event after reload. The metadata is encrypted in the same state record.
export async function pendingDmReceives({ transport = 'gateway' } = {}) {
    if (!['gateway', 'native-media', 'native-edit'].includes(transport)) throw new TypeError('Unsupported receive transport');
    if (_sealRequired && !_sealer) throw new E2EDecryptError('E2E state locked');
    await _ready(_cryptoContext());
    const context = _stateContext(), webId = _currentWebId();
    const prefix = 'proxion_e2e_state_', suffix = webId ? '::' + webId : '';
    const keys = Array.from({ length: appStorage.length }, (_, i) => appStorage.key(i));
    const rows = [];
    for (const key of keys) {
        if (!context.current()) throw new E2EDecryptError('State context changed');
        if (!key?.startsWith(prefix) || (suffix ? !key.endsWith(suffix) : key.includes('::'))) continue;
        const peerId = key.slice(prefix.length, suffix ? -suffix.length : undefined);
        let state;
        try { state = await _decState(appStorage.getItem(key), 'e2e-state', peerId); } catch { continue; }
        if (!context.current()) throw new E2EDecryptError('State context changed');
        if (!state?.rootKey) continue;
        for (const [receiveId, data] of Object.entries(state.pendingReceiveData || {})) {
            if (/^[a-f0-9]{64}$/.test(receiveId) && data?.transport === transport
                    && typeof state.pendingReceives?.[receiveId] === 'string') {
                rows.push({ peerId, receiveId, content: state.pendingReceives[receiveId], data });
            }
        }
    }
    return rows;
}

// Cancellation is safe only before any target has spent a send key. This
// serialized read also recognizes preparation interrupted before job.frames.
export function hasPendingDmSend(peerId, sendId) {
    return _serialize(peerId, async () => !!(await loadRatchetState(peerId))?.pendingSends?.[sendId]);
}
export function cachedPeerPub(peerId) { return _peerPub(peerId); }

// A native file header may be waiting in a different transport from text on
// this same chain. Hold later encryption until that exact header is durably
// consumed. Custody alone must never call this release operation.
export class E2EHeaderPendingError extends Error {
    constructor(message = 'An earlier file header is awaiting durable receive') {
        super(message); this.name = 'E2EHeaderPendingError';
    }
}
export function dmSendHoldState(peerId, sendId) {
    return _serialize(peerId, async () => (await loadRatchetState(peerId))?.sendHolds?.[sendId] || null);
}
export function releaseDmSendHold(peerId, sendId, current = () => true) {
    return _serialize(peerId, async context => {
        const active = () => context.current() && current();
        if (!active()) return false;
        const state = await loadRatchetState(peerId);
        if (!active()) return false;
        if (state?.sendHolds?.[sendId] === 'received') return true;
        if (state?.sendHolds?.[sendId] !== 'waiting' || state.sendBarrier !== sendId
                || !state.pendingSends?.[sendId]) return false;
        const next = { ...state, sendHolds: { ...state.sendHolds, [sendId]: 'received' } };
        delete next.sendBarrier;
        await saveRatchetState(peerId, next, { current: active });
        return true;
    });
}

export function finishDmSend(peerId, sendId, current = () => true) {
    return _serialize(peerId, async context => {
        const callerCurrent = current;
        current = () => context.current() && callerCurrent();
        if (!current()) return false;
        const state = await loadRatchetState(peerId);
        if (!current()) return false;
        if (state?.sendBarrier === sendId || state?.sendHolds?.[sendId] === 'waiting') return false;
        if (!state?.pendingSends?.[sendId]) return true;
        const next = { ...state, pendingSends: { ...state.pendingSends }, sendHolds: { ...state.sendHolds } };
        delete next.sendHolds[sendId];
        delete next.pendingSends[sendId];
        await saveRatchetState(peerId, next, { current });
        return true;
    });
}

const _SEND_JOB_PREFIX = 'proxion_e2e_send_job_';
function _sendJobKey(id) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw Error('Invalid send job id');
    return e2eScopedKey(_SEND_JOB_PREFIX + id);
}
export async function saveDmSendJob(job, current = () => true) {
    if (_sealRequired && !_sealer) throw new E2EDecryptError('E2E state locked');
    await _ready(_cryptoContext());
    if (!_stateEncKey) throw Error('Encrypted send storage unavailable');
    const context = _stateContext(), key = _sendJobKey(job.id);
    const enc = await _encState({ job }, 'e2e-send-job', job.id);
    if (!current() || !context.current() || key !== _sendJobKey(job.id)) throw Error('Send context changed');
    await appStorage.setItemDurable(key, enc);
}
export async function listDmSendJobs() {
    if (_sealRequired && !_sealer) throw new E2EDecryptError('E2E state locked');
    await _ready(_cryptoContext());
    const context = _stateContext(), webId = _currentWebId(), suffix = webId ? '::' + webId : '';
    const keys = Array.from({ length: appStorage.length }, (_, i) => appStorage.key(i));
    const jobs = [];
    for (const key of keys) {
        if (!context.current()) throw Error('Send context changed');
        if (!key?.startsWith(_SEND_JOB_PREFIX) || (suffix ? !key.endsWith(suffix) : key.includes('::'))) continue;
        const jobId = key.slice(_SEND_JOB_PREFIX.length, suffix ? -suffix.length : undefined);
        let row;
        try { row = await _decState(appStorage.getItem(key), 'e2e-send-job', jobId); } catch { continue; }
        if (!context.current()) throw Error('Send context changed');
        if (row?.job && key === _sendJobKey(row.job.id)) jobs.push(row.job);
    }
    return jobs;
}
export function removeDmSendJob(id, current = () => true) {
    if (!current() || !_cryptoContext().current()) return false;
    appStorage.removeItem(_sendJobKey(id));
    return true;
}

/**
 * Re-wraps ratchet state, DM send jobs, and PQ seeds between `from` and `to` app-lock sealers.
 * With the same sealer for both, only records still stored plain are sealed.
 * A non-extractable identity is replaced by a seed-held one at init instead.
 */
export async function e2eReseal(from, to) {
    const leftovers = !!from && from === to;
    const webId = _currentWebId();
    const suffix = webId ? '::' + webId : '';
    const matchScoped = (key, prefix) => key?.startsWith(prefix) && (suffix ? key.endsWith(suffix) : !key.includes('::'));
    const lsKeys = Array.from({ length: appStorage.length }, (_, i) => appStorage.key(i));
    for (const key of lsKeys) {
        let purpose = null, id = '';
        if (matchScoped(key, 'proxion_e2e_state_')) {
            purpose = 'e2e-state';
            id = key.slice('proxion_e2e_state_'.length, suffix ? -suffix.length : undefined);
        } else if (matchScoped(key, _SEND_JOB_PREFIX)) {
            purpose = 'e2e-send-job';
            id = key.slice(_SEND_JOB_PREFIX.length, suffix ? -suffix.length : undefined);
        } else continue;
        const val = appStorage.getItem(key);
        if (!val) continue;
        let inner = val;
        if (isSealedRecord(val)) {
            // Sealing plain leftovers (no `from`): a record already sealed stays as it is.
            if (leftovers || (!from && to)) continue;
            if (!from) throw new E2EDecryptError('E2E state locked');
            inner = await from.open(val, purpose, id);
            if (typeof inner !== 'string') throw new E2EDecryptError('E2E state unreadable');
        }
        const next = to ? await to.seal(inner, purpose, id) : inner;
        // A ratchet step that wrote meanwhile already used the current sealer.
        if (appStorage.getItem(key) === val) appStorage.setItem(key, next);
    }
    try {
        const db = await _openKeyDb();
        const keyNames = await new Promise((resolve, reject) => {
            const r = db.transaction(_KEY_STORE, 'readonly').objectStore(_KEY_STORE).getAllKeys();
            r.onsuccess = () => resolve(r.result || []);
            r.onerror = () => reject(r.error);
        });
        const updates = [];
        for (const recKey of keyNames) {
            if (typeof recKey !== 'string' || !['::xwing', '::mldsa', _RETIRED_XWING].some(end => recKey.endsWith(end))) continue;
            const record = await _idbGetKeys(recKey);
            if (!record) continue;
            let inner = record;
            if (record.sealed !== undefined) {
                if (leftovers || (!from && to)) continue;
                if (!from) throw new E2EDecryptError('E2E state locked');
                inner = await from.open(record.sealed, 'e2e-seed', recKey);
                if (!inner || !inner.iv || !inner.ct) throw new E2EDecryptError('E2E seed unreadable');
            }
            const next = to ? { v: 2, sealed: await to.seal(inner, 'e2e-seed', recKey) } : inner;
            updates.push({ recKey, next, prev: JSON.stringify(record) });
        }
        if (updates.length) {
            await new Promise((resolve, reject) => {
                const tx = db.transaction(_KEY_STORE, 'readwrite'), store = tx.objectStore(_KEY_STORE);
                for (const { recKey, next, prev } of updates) {
                    const r = store.get(recKey);
                    r.onsuccess = () => { if (JSON.stringify(r.result) === prev) store.put(next, recKey); };
                }
                tx.oncomplete = () => resolve();
                tx.onabort = tx.onerror = () => reject(tx.error || Error('Key storage failed'));
            });
        }
    } catch (err) {
        if (err instanceof E2EDecryptError) throw err;
    }
    return true;
}

// ── Internal DH ratchet helpers ───────────────────────────────────────────────

const ZERO_ROOT = new Uint8Array(32);

const _concat = (a, b) => { const out = new Uint8Array(a.length + b.length); out.set(a); out.set(b, a.length); return out; };

// ── Post-quantum ratchet step ────────────────────────────────────────────────
// Each side advertises a short-lived X-Wing key (`pq_pub`) until the peer uses
// it. Starting a new sending chain, a side encapsulates to the peer's latest key
// and mixes that secret into the root-key step with the X25519 result; every
// message of that chain carries the ciphertext (`pq_ct`) and the key it used
// (`pq_ref`). The receiver mixes the same secret, then rotates its key. Running
// sessions, including classical ones, gain post-quantum protection and heal
// after a compromise once both sides have taken a step. Pod DMs use the step
// and the handshake (`pqTransport`); gateway DMs use the step only (`pqSteps`),
// once the user's gateway forwards the fields (`pq_dm_fields`).
async function _pqId(pubBytes) {
    return b64uEnc(new Uint8Array(await crypto.subtle.digest('SHA-256', pubBytes)).slice(0, 12));
}
async function _newPqSelf() {
    const seed = crypto.getRandomValues(new Uint8Array(MLKEM1024_P384.seed));
    const pub = (await kemKeyPair(seed)).publicKey;
    return { id: await _pqId(pub), seed: b64uEnc(seed), pub: b64uEnc(pub) };
}
/** Decrypt options from an envelope's post-quantum header fields. */
export function pqHeaderFromEnvelope(env) {
    const pick = key => typeof env?.[key] === 'string' ? env[key] : undefined;
    const out = { kem: pick('kem'), pqPub: pick('pq_pub'), pqCt: pick('pq_ct'), pqRef: pick('pq_ref') };
    for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key];
    if (env?.e2e_v === RATCHET_V1 || env?.e2e_v === RATCHET_V2) out.e2eV = env.e2e_v;
    return out;
}

// With the peer's MLKEM1024-P384 key, the first root key also depends on a KEM
// shared secret; its ciphertext travels as `kem` until the peer replies.
async function _initSenderState(peerPubB64u, peerXwingB64u = null, version = RATCHET_V2) {
    const ratchetKp = await crypto.subtle.generateKey(
        { name: 'X25519' }, true, ['deriveBits']);
    const ratchetPubJwk = await crypto.subtle.exportKey('jwk', ratchetKp.publicKey);
    const ratchetPrivJwk = await crypto.subtle.exportKey('jwk', ratchetKp.privateKey);

    const peerKey = await crypto.subtle.importKey(
        'raw', b64uDec(peerPubB64u), { name: 'X25519' }, false, []);
    const dhBits = new Uint8Array(await crypto.subtle.deriveBits(
        { name: 'X25519', public: peerKey }, ratchetKp.privateKey, 256));

    let ikm = dhBits, pqCt = null;
    if (peerXwingB64u) {
        const { cipherText, sharedSecret } = await kemEncapsulate(b64uDec(peerXwingB64u));
        ikm = _concat(dhBits, sharedSecret); pqCt = b64uEnc(cipherText);
    }
    const hash = version === RATCHET_V2 ? 'SHA-384' : 'SHA-256';
    const { newRootKey: rootKey, chainKey: sendChain } = await kdfRk(ZERO_ROOT, ikm, hash);

    return {
        v: version,
        ...(pqCt ? { pq: 1, pqCt } : {}),
        rootKey: Array.from(rootKey),
        myRatchetPrivJwk: ratchetPrivJwk,
        myRatchetPub: ratchetPubJwk.x,
        theirRatchetPub: peerPubB64u,
        pendingDhRatchet: false,
        sendChain: Array.from(sendChain),
        sendMsgNum: 0,
        sendPrevLen: 0,
        recvChain: null,
        recvMsgNum: 0,
        skippedKeys: {},
    };
}

async function _initReceiverState(senderRatchetPubB64u, identityKey, kemB64u = null, version = RATCHET_V1) {
    const senderRatchetKey = await crypto.subtle.importKey(
        'raw', b64uDec(senderRatchetPubB64u), { name: 'X25519' }, false, []);

    // Derive initial recv chain (symmetric with sender's send chain)
    const dhBits = new Uint8Array(await crypto.subtle.deriveBits(
        { name: 'X25519', public: senderRatchetKey }, identityKey, 256));
    let ikm = dhBits;
    if (kemB64u) {
        const key = _myXwing;
        if (!key) throw new E2EDecryptError('No post-quantum key on this device');
        let cipherText;
        try { cipherText = b64uDec(kemB64u); } catch { throw new E2EDecryptError('Invalid post-quantum ciphertext'); }
        if (cipherText.length !== MLKEM1024_P384.cipherText) throw new E2EDecryptError('Invalid post-quantum ciphertext');
        ikm = _concat(dhBits, await key.decapsulate(cipherText));
    }
    const hash = version === RATCHET_V2 ? 'SHA-384' : 'SHA-256';
    const { newRootKey: rootKey, chainKey: recvChain } = await kdfRk(ZERO_ROOT, ikm, hash);

    // Pre-derive send chain: generate own ratchet keypair + DH ratchet step
    const myRatchetKp = await crypto.subtle.generateKey(
        { name: 'X25519' }, true, ['deriveBits']);
    const myRatchetPubJwk = await crypto.subtle.exportKey('jwk', myRatchetKp.publicKey);
    const myRatchetPrivJwk = await crypto.subtle.exportKey('jwk', myRatchetKp.privateKey);

    const dhBits2 = new Uint8Array(await crypto.subtle.deriveBits(
        { name: 'X25519', public: senderRatchetKey }, myRatchetKp.privateKey, 256));
    const { newRootKey: newRoot, chainKey: sendChain } = await kdfRk(rootKey, dhBits2, hash);

    return {
        v: version,
        ...(kemB64u ? { pq: 1 } : {}),
        rootKey: Array.from(newRoot),
        myRatchetPrivJwk,
        myRatchetPub: myRatchetPubJwk.x,
        theirRatchetPub: senderRatchetPubB64u,
        pendingDhRatchet: false,
        sendChain: Array.from(sendChain),
        sendMsgNum: 0,
        sendPrevLen: 0,
        recvChain: Array.from(recvChain),
        recvMsgNum: 0,
        skippedKeys: {},
    };
}

// Buffer skipped keys from current recv chain up to `upTo` and apply DH ratchet step.
async function _dhRatchetReceive(state, newRatchetPubB64u, pn, pq = null) {
    // Advance current recv chain to pn, buffering skipped keys. `pn` arrives off
    // the wire (attacker-controlled), so bound the work with MAX_SKIP exactly as
    // the in-chain loop does — otherwise a forged huge pn spins this in an
    // unbounded HMAC loop and exhausts memory (a classic Double Ratchet DoS).
    // recvChain can be null when we have only ever sent (no recv chain yet);
    // there is nothing to buffer in that case.
    //
    // Keys of chains older than the one being retired are dropped here: after this
    // step only the retiring chain and the new one can still have late messages
    // worth waiting for. At most MAX_SKIP keys of the retiring chain are derived;
    // if more of its messages are missing, the rest are given up rather than
    // failing every message of the new chain (whose header repeats the same pn).
    const retiring = state.theirRatchetPub;
    for (const k of Object.keys(state.skippedKeys)) {
        if (!k.startsWith(retiring + ':')) delete state.skippedKeys[k];
    }
    const hash = _stateHash(state);
    let recvChain = state.recvChain ? new Uint8Array(state.recvChain) : null;
    const stop = Math.min(pn, state.recvMsgNum + MAX_SKIP);
    while (recvChain && state.recvMsgNum < stop) {
        const { msgKey: sk, nextKey } = await advanceChain(recvChain, hash);
        state.skippedKeys[state.theirRatchetPub + ':' + state.recvMsgNum] = b64uEnc(sk);
        recvChain = nextKey;
        state.recvMsgNum++;
    }
    _capSkippedKeys(state);

    const newRatchetKey = await crypto.subtle.importKey(
        'raw', b64uDec(newRatchetPubB64u), { name: 'X25519' }, false, []);
    const myRatchetPriv = await crypto.subtle.importKey(
        'jwk', state.myRatchetPrivJwk, { name: 'X25519' }, false, ['deriveBits']);
    const dhBits = new Uint8Array(await crypto.subtle.deriveBits(
        { name: 'X25519', public: newRatchetKey }, myRatchetPriv, 256));

    let ikm = dhBits;
    if (pq?.pqCt) {
        const mine = [state.pqSelf, state.pqSelfPrev].find(key => key && key.id === pq.pqRef);
        if (!mine) throw new E2EDecryptError('Unknown post-quantum ratchet key');
        let cipherText;
        try { cipherText = b64uDec(pq.pqCt); } catch { throw new E2EDecryptError('Invalid post-quantum ratchet ciphertext'); }
        if (cipherText.length !== MLKEM1024_P384.cipherText) throw new E2EDecryptError('Invalid post-quantum ratchet ciphertext');
        ikm = _concat(dhBits, await kemDecapsulate(cipherText, b64uDec(mine.seed)));
        // The peer used our current key: rotate, keeping it for late chains. A
        // previous key leaves the current (still advertised) one in place.
        if (mine === state.pqSelf) { state.pqSelfPrev = state.pqSelf; state.pqSelf = await _newPqSelf(); }
        state.pq = 1;
    }
    const { newRootKey, chainKey: newRecvChain } = await kdfRk(
        new Uint8Array(state.rootKey), ikm, hash);

    state.rootKey = Array.from(newRootKey);
    state.recvChain = Array.from(newRecvChain);
    state.recvMsgNum = 0;
    state.theirRatchetPub = newRatchetPubB64u;
    state.pendingDhRatchet = true;
    return state;
}

// Keep at most MAX_SKIPPED_KEYS buffered keys, evicting the oldest. Object key
// order is insertion order for these non-numeric keys, and survives JSON storage.
function _capSkippedKeys(state) {
    const keys = Object.keys(state.skippedKeys);
    for (let i = 0; i < keys.length - MAX_SKIPPED_KEYS; i++) delete state.skippedKeys[keys[i]];
}

// Generate new ratchet keypair and advance send chain.
async function _dhRatchetSend(state, pqOn = false) {
    const newKp = await crypto.subtle.generateKey(
        { name: 'X25519' }, true, ['deriveBits']);
    const newPubJwk  = await crypto.subtle.exportKey('jwk', newKp.publicKey);
    const newPrivJwk = await crypto.subtle.exportKey('jwk', newKp.privateKey);

    const theirKey = await crypto.subtle.importKey(
        'raw', b64uDec(state.theirRatchetPub), { name: 'X25519' }, false, []);
    const dhBits = new Uint8Array(await crypto.subtle.deriveBits(
        { name: 'X25519', public: theirKey }, newKp.privateKey, 256));

    let ikm = dhBits;
    state.pqChain = null;
    if (pqOn && state.pqPeer) {
        const { cipherText, sharedSecret } = await kemEncapsulate(b64uDec(state.pqPeer.pub));
        ikm = _concat(dhBits, sharedSecret);
        state.pqChain = { ct: b64uEnc(cipherText), ref: state.pqPeer.id };
        state.pqPeerUsed = state.pqPeer.id;
        state.pqPeer = null;
        state.pq = 1;
    }
    const { newRootKey, chainKey: newSendChain } = await kdfRk(
        new Uint8Array(state.rootKey), ikm, _stateHash(state));

    state.sendPrevLen = state.sendMsgNum;
    state.sendChain = Array.from(newSendChain);
    state.sendMsgNum = 0;
    state.rootKey = Array.from(newRootKey);
    state.myRatchetPrivJwk = newPrivJwk;
    state.myRatchetPub = newPubJwk.x;
    state.pendingDhRatchet = false;
    return state;
}

// ── ratchetEncrypt ────────────────────────────────────────────────────────────

export function ratchetEncrypt(peerId, plaintext, opts = {}) {
    return _serialize(peerId, context => _ratchetEncryptImpl(peerId, plaintext,
        { ...opts, current: () => context.current() && (!opts.current || opts.current()) }));
}
async function _ratchetEncryptImpl(peerId, plaintext, opts = {}) {
    await _ready(_cryptoContext());
    if (!e2eSupported) throw new Error('E2E not supported in this browser');

    const current = opts.current || (() => true), sendId = opts.sendId;
    if (sendId !== undefined && (typeof sendId !== 'string' || !/^[a-f0-9]{64}$/.test(sendId))) throw Error('Invalid send id');
    if (opts.holdForReceive && !sendId) throw Error('A receive hold requires a stable send id');
    if (!current()) throw Error('Send context changed');
    let state = await loadRatchetState(peerId);
    if (!current()) throw Error('Send context changed');
    // The contact's key changed since this session started (they replaced their
    // keys, or a new browser of theirs made new ones): their new keys cannot read
    // it, and whoever kept the old ones could. Start a new session to the new key,
    // with the post-quantum handshake as at any start. Prepared sends of the old
    // session are dropped with it (their ciphertext is for the old session).
    let restartFrom = null;
    const peerNow = _peerPub(peerId);
    if (state && peerNow && _sessionPeerKey(state, peerId) !== peerNow) {
        if (opts.peerPub && opts.peerPub !== peerNow) throw new Error('Peer key changed since this send was planned');
        // A caller whose transport cannot carry the handshake (sealed edits and
        // reactions) waits for the next message, which starts the session.
        if (_peerXwing(peerId) && !(opts.pq === true && opts.pqInit !== false && _myXwing)) {
            throw new Error('Peer key changed: the next message starts a new session');
        }
        restartFrom = state;
        state = null;
    }
    if (sendId && state?.pendingSends?.[sendId]) {
        // Old preparations without a hold cannot silently acquire one at an
        // already-spent position. A previously released hold replays unchanged.
        if (opts.holdForReceive && !state.sendHolds?.[sendId]) {
            throw new E2EHeaderPendingError('Prepared header lacks original receive-hold evidence');
        }
        return { ...state.pendingSends[sendId] };
    }
    if (state?.sendBarrier) throw new E2EHeaderPendingError();
    if (sendId && Object.keys(state?.pendingSends || {}).length >= 64) throw Error('Pending send recovery is full');
    // A failed commit must not advance the live sender session either.
    if (state) state = JSON.parse(JSON.stringify(state));
    if (state && typeof state.peerKey !== 'string' && peerNow) state.peerKey = peerNow;

    if (!state) {
        const peerPubB64u = opts.peerPub || _peerPub(peerId);
        if (!peerPubB64u) throw new Error('No E2E pubkey cached for peer: ' + peerId);
        // Only callers whose transport carries `kem` (pod DMs) start a
        // post-quantum session; other transports keep the classical handshake.
        const peerXwing = opts.pq === true && opts.pqInit !== false && _myXwing ? (opts.peerXwing || _peerXwing(peerId)) : null;
        const version = opts.e2eV === RATCHET_V1 ? RATCHET_V1 : RATCHET_V2;
        state = _withPeerEpoch(await _initSenderState(peerPubB64u, peerXwing, version), peerId);
        state.peerKey = peerPubB64u;
        if (restartFrom) {
            // Keep the save counter rising, or the old copy in the pod would win on
            // load; keep decrypted messages still waiting to be saved.
            if (Number.isSafeInteger(restartFrom.ver)) state.ver = restartFrom.ver;
            for (const field of ['pendingReceives', 'pendingReceiveData']) if (restartFrom[field] !== undefined) state[field] = restartFrom[field];
        }
    } else if (state.pendingDhRatchet) {
        state = await _dhRatchetSend(state, opts.pq === true && !!_myXwing);
    }
    if (opts.pq === true && _myXwing && !state.pqSelf) state.pqSelf = await _newPqSelf();

    const msgNum     = state.sendMsgNum;
    const pn         = state.sendPrevLen;
    const ratchetPub = state.myRatchetPub;

    const { msgKey, nextKey } = await advanceChain(new Uint8Array(state.sendChain), _stateHash(state));
    state.sendChain = Array.from(nextKey);
    state.sendMsgNum++;

    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce },
        await _aesKey(msgKey),
        _ENC.encode(plaintext)));

    const result = { ciphertext: b64uEnc(ct), nonce: b64uEnc(nonce), msgNum, pn, ratchetPub,
        e2eV: state.v || RATCHET_V1,
        // Repeated until the peer replies, so whichever message arrives first can start its session.
        ...(state.pqCt && !state.recvChain ? { kem: state.pqCt } : {}),
        ...(opts.pq === true && state.pqSelf ? { pqPub: state.pqSelf.pub } : {}),
        // Every message of a post-quantum chain names its step, whichever path
        // sends it: the first one to arrive must let the receiver take the step.
        ...(state.pqChain ? { pqCt: state.pqChain.ct, pqRef: state.pqChain.ref } : {}) };
    if (sendId) state.pendingSends = { ...state.pendingSends, [sendId]: result };
    if (opts.holdForReceive) {
        state.sendHolds = { ...state.sendHolds, [sendId]: 'waiting' };
        state.sendBarrier = sendId;
    }
    await saveRatchetState(peerId, state, { current });
    return result;
}

// ── ratchetDecrypt ────────────────────────────────────────────────────────────

// opts.allowInit (default true): when false and no session exists for peerId,
// throw E2ENoSessionError instead of creating a responder session from the
// message's ratchet_pub. Callers that have not authenticated the sender pass
// false, so an unauthenticated message can never establish the peer's session.
export function ratchetDecrypt(peerId, ciphertextB64u, nonceB64u, msgNum, ratchetPubB64u, pn = 0, opts = {}) {
    return _serialize(peerId, context => _ratchetDecryptImpl(peerId, ciphertextB64u, nonceB64u, msgNum, ratchetPubB64u, pn,
        { ...opts, current: () => context.current() && (!opts.current || opts.current()) }));
}

// True when the session with peerId began with the post-quantum handshake.
export function ratchetSessionQuantumSafe(peerId) {
    return _serialize(peerId, async () => (await loadRatchetState(peerId))?.pq === 1);
}

// True when a ratchet session exists for peerId (serialized with ratchet ops).
export function hasRatchetSession(peerId) {
    return _serialize(peerId, async () => !!(await loadRatchetState(peerId)));
}
async function _ratchetDecryptImpl(peerId, ciphertextB64u, nonceB64u, msgNum, ratchetPubB64u, pn = 0, opts = {}) {
    await _ready(_cryptoContext());
    if (!e2eSupported) throw new E2EDecryptError('E2E not supported');
    if (!ratchetPubB64u) throw new E2EDecryptError('ratchet_pub required');
    msgNum = Number(msgNum);
    pn = Number(pn ?? 0);
    if (!Number.isSafeInteger(msgNum) || msgNum < 0 || !Number.isSafeInteger(pn) || pn < 0) {
        throw new E2EDecryptError('invalid msg_num or pn');
    }

    const current = opts.current || (() => true);
    const identityKey = _myPrivKey;
    if (!current()) throw new E2EDecryptError('Receive context changed');
    const receiveId = opts.receiveId;
    if (receiveId !== undefined && (typeof receiveId !== 'string' || !/^[a-f0-9]{64}$/.test(receiveId))) {
        throw new E2EDecryptError('Invalid receive fingerprint');
    }
    let state = await loadRatchetState(peerId);
    if (!current()) throw new E2EDecryptError('Receive context changed');
    if (receiveId && state?.pendingReceives?.[receiveId] !== undefined) {
        return state.pendingReceives[receiveId];
    }
    if (receiveId && Object.keys(state?.pendingReceives || {}).length >= 64) {
        throw new E2EDecryptError('Pending receive recovery is full');
    }

    // Work on a COPY and commit only after the GCM tag verifies (saveRatchetState
    // below). loadRatchetState hands back the live in-memory cached object by
    // reference; mutating it before the message is proven authentic lets a single
    // forged/corrupt ciphertext (valid ratchet_pub header, bad tag) advance — or
    // DH-ratchet — the live session and brick every subsequent real message until
    // reload. Signal commits post-decrypt for exactly this reason.
    if (state) state = JSON.parse(JSON.stringify(state));
    // Kept for a crossed handshake (below): the main path mutates `state`.
    const before = state ? JSON.parse(JSON.stringify(state)) : null;

    const skipKey = ratchetPubB64u + ':' + msgNum;
    let msgKey;

    // A buffered key is tried before any ratchet step: a late message from an
    // older chain must not DH-ratchet the session back onto that chain's key.
    if (state && Object.prototype.hasOwnProperty.call(state.skippedKeys, skipKey)) {
        msgKey = b64uDec(state.skippedKeys[skipKey]);
        delete state.skippedKeys[skipKey];
    } else {
        if (!state) {
            if (opts && opts.allowInit === false) throw new E2ENoSessionError('No session for peer');
            // On a transport that carries the handshake, a peer known to publish an
            // X-Wing key must use it: a missing `kem` is a downgrade, not a fallback.
            // With no session here, a message without it is one of a session this
            // device does not hold (see E2EStaleSessionError).
            if (opts.pqTransport === true && !opts.kem && _peerRequiresPq(peerId)) {
                throw new E2EStaleSessionError('Post-quantum handshake required');
            }
            const kem = opts.pqTransport === true ? opts.kem || null : null;
            const version = opts.e2eV === RATCHET_V1 ? RATCHET_V1 : RATCHET_V2;
            state = _withPeerKey(_withPeerEpoch(await _initReceiverState(ratchetPubB64u, identityKey, kem, version), peerId), peerId, opts);
        } else if (ratchetPubB64u !== state.theirRatchetPub) {
            try {
                state = await _dhRatchetReceive(state, ratchetPubB64u, pn, opts.pqTransport === true || opts.pqSteps === true ? opts : null);
            } catch (err) {
                // A crossed handshake's first message is no ratchet step of ours.
                const crossed = err instanceof E2EDecryptError
                    && await _crossedInitDecrypt(peerId, before, ciphertextB64u, nonceB64u, msgNum, ratchetPubB64u, pn, identityKey, opts);
                if (!crossed) throw _lostSession(before) ? new E2EStaleSessionError(err.message) : err;
                return _finishDecrypt(peerId, crossed.state, _DEC.decode(crossed.plain), crossed.readOnly ? { ...opts, pqPub: undefined } : opts, current, receiveId);
            }
        }
        if (msgNum < state.recvMsgNum) {
            throw new E2EDecryptError('Message already consumed: msgNum=' + msgNum);
        }
        // Checked before any key is derived: bounded work per message.
        if (msgNum - state.recvMsgNum > MAX_SKIP) {
            throw new E2EDecryptError('Skip buffer overflow at msgNum=' + msgNum);
        }
        if (!state.recvChain) throw new E2EStaleSessionError('no receiving chain');
        const hash = _stateHash(state);
        while (state.recvMsgNum < msgNum) {
            const { msgKey: sk, nextKey } = await advanceChain(new Uint8Array(state.recvChain), hash);
            state.skippedKeys[state.theirRatchetPub + ':' + state.recvMsgNum] = b64uEnc(sk);
            state.recvChain = Array.from(nextKey);
            state.recvMsgNum++;
        }
        const { msgKey: mk, nextKey } = await advanceChain(new Uint8Array(state.recvChain), hash);
        msgKey = mk;
        state.recvChain = Array.from(nextKey);
        state.recvMsgNum++;
        _capSkippedKeys(state);
    }

    let plain;
    try {
        plain = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: b64uDec(nonceB64u) },
            await _aesKey(msgKey),
            b64uDec(ciphertextB64u));
    } catch {
        const crossed = await _crossedInitDecrypt(peerId, before, ciphertextB64u, nonceB64u, msgNum, ratchetPubB64u, pn, identityKey, opts);
        if (!crossed) {
            const message = 'AES-GCM decryption failed for msgNum=' + msgNum;
            throw _lostSession(before) ? new E2EStaleSessionError(message) : new E2EDecryptError(message);
        }
        ({ plain, state } = crossed);
        // A start we did not adopt teaches us no keys.
        if (crossed.readOnly) opts = { ...opts, pqPub: undefined };
    }
    return _finishDecrypt(peerId, state, _DEC.decode(plain), opts, current, receiveId);
}

async function _finishDecrypt(peerId, state, text, opts, current, receiveId) {
    // The peer has replied, so it holds the session: stop repeating the handshake.
    if (state.pqCt && state.recvChain) delete state.pqCt;
    // Remember the peer's advertised ratchet key. Headers are not bound by the
    // message key, so only a message whose sender the caller authenticated
    // (signed envelope) may change it.
    if ((opts.pqTransport === true || opts.pqSteps === true) && opts.allowInit !== false && typeof opts.pqPub === 'string') {
        let pub = null;
        try { pub = b64uDec(opts.pqPub); } catch { /* Ignored below. */ }
        if (pub && pub.length === MLKEM1024_P384.publicKey) {
            const id = await _pqId(pub);
            if (id !== state.pqPeerUsed && id !== state.pqPeer?.id) state.pqPeer = { id, pub: opts.pqPub };
        }
    }
    if (receiveId) {
        state.pendingReceives = { ...state.pendingReceives, [receiveId]: text };
        if (opts.receiveData) state.pendingReceiveData = { ...state.pendingReceiveData, [receiveId]: opts.receiveData };
    }
    // Storage failure is retryable; do not mislabel it as invalid ciphertext.
    await saveRatchetState(peerId, state, { current });
    return text;
}

// Both sides started a session before either saw the other's first message
// (two contacts writing first at the same moment, or a slow relay). Each then
// holds its own initiator session and the other's first message is no step of
// it. The message is tried as the session start it is; it is accepted only if
// it authenticates under that start. One session must survive on both sides:
// the start with the smaller ratchet key wins. The side whose start lost adopts
// the winning session; the winner keeps its own and reads the losing chain's
// messages without adopting it. Only an initiator session that has never
// received can be replaced, so an established session is never taken over.
const CROSSED_SEEN_MAX = 64;

// No session the sender could be writing on: none, or only our unanswered start.
const _lostSession = before => !before || !before.recvChain;
// A responder session records the sender's long-term key: the one its signed
// envelope names (`opts.peerPub`, verified senders only), else the cached one.
function _withPeerKey(state, peerId, opts) {
    const key = typeof opts.peerPub === 'string' && unb64uStrict(opts.peerPub, 32) ? opts.peerPub : _peerPub(peerId);
    if (key) state.peerKey = key;
    return state;
}
async function _crossedInitDecrypt(peerId, before, ciphertextB64u, nonceB64u, msgNum, ratchetPubB64u, pn, identityKey, opts) {
    if (!before || opts.allowInit === false || pn !== 0 || ratchetPubB64u === before.theirRatchetPub) return null;
    if (opts.pqTransport === true && !opts.kem && _peerRequiresPq(peerId)) return null;
    if (msgNum > MAX_SKIP) return null;
    const seenKey = ratchetPubB64u + ':' + msgNum;
    if ((before.crossedSeen || []).includes(seenKey)) return null;
    const kem = opts.pqTransport === true ? opts.kem || null : null;
    const version = opts.e2eV === RATCHET_V1 ? RATCHET_V1 : RATCHET_V2;
    let started;
    try { started = _withPeerKey(await _initReceiverState(ratchetPubB64u, identityKey, kem, version), peerId, opts); }
    catch { return null; }
    const hash = _stateHash(started);
    while (started.recvMsgNum < msgNum) {
        const { msgKey: sk, nextKey } = await advanceChain(new Uint8Array(started.recvChain), hash);
        started.skippedKeys[ratchetPubB64u + ':' + started.recvMsgNum] = b64uEnc(sk);
        started.recvChain = Array.from(nextKey);
        started.recvMsgNum++;
    }
    const { msgKey, nextKey } = await advanceChain(new Uint8Array(started.recvChain), hash);
    let plain;
    try {
        plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64uDec(nonceB64u) }, await _aesKey(msgKey), b64uDec(ciphertextB64u));
    } catch { return null; }
    started.recvChain = Array.from(nextKey);
    started.recvMsgNum++;
    const unanswered = !before.recvChain && !before.sendPrevLen;
    if (unanswered && ratchetPubB64u < before.myRatchetPub) {
        // Our start lost: continue on the peer's. Prepared sends and receives
        // and our advertised post-quantum keys stay valid on any session.
        const carry = ['pendingSends', 'sendHolds', 'sendBarrier', 'pendingReceives', 'pendingReceiveData', 'pqSelf', 'pqSelfPrev', 'pqPeer'];
        const state = { ...started };
        for (const field of carry) if (before[field] !== undefined) state[field] = before[field];
        return { plain, state };
    }
    // The contact restored or replaced its keys elsewhere (docs/KEY_BACKUP.md):
    // its new device cannot read this session, and its signed first message
    // starts a new one. Adopted only when the contact's pod now publishes a
    // higher key epoch than this session started under, so replaying an older
    // start cannot take a session over; a replaced key reaches here only after
    // its key change was recorded (freshPeerKeyEpoch). The peer queue is held
    // while the epoch is read.
    // An unanswered start of ours that won is replaced too: it went to keys the
    // contact has since replaced or restored.
    if (typeof opts.peerKeyEpoch === 'function') {
        let epoch = null;
        try { epoch = await opts.peerKeyEpoch(); } catch { epoch = null; }
        if (_epochOf(epoch) !== null && epoch > (before.peerEpoch || 0)) {
            // The key change, if any, was recorded by the epoch read.
            const state = { ...started, peerEpoch: epoch, ...(_peerPub(peerId) ? { peerKey: _peerPub(peerId) } : {}) };
            // Keep the save counter rising, or an older copy in the pod would win on load.
            if (Number.isSafeInteger(before.ver)) state.ver = before.ver;
            for (const field of ['pendingReceives', 'pendingReceiveData', 'pqSelf', 'pqSelfPrev']) if (before[field] !== undefined) state[field] = before[field];
            return { plain, state };
        }
    }
    // Our start won (or we already have the session): read only, never replay.
    const state = { ...before, crossedSeen: [...(before.crossedSeen || []), seenKey].slice(-CROSSED_SEEN_MAX) };
    return { plain, state, readOnly: true };
}

// ── Test utility (not for production use) ────────────────────────────────────

export function _resetForTesting() {
    _dropPqKeys();
    _pqLockState = null; unlockPq();
    _runtimeOwner = undefined; _runtimeEpoch = null; _runtimeGeneration++;
    _activityCheck = () => true; _wasActive = true;
    _myPrivKey = null;
    _myPubB64u = null;
    _stateEncKey = null;
    _initDone = false;
    _initPromise = null;
    e2eSupported = false;
    _publishedEpoch = null; _epochRead = null; _lastAhead = false; _freshIdentity = undefined;
    _peerKeyReadAt.clear();
    _keyDbPromise?.then(db => db.close(), () => {});
    _keyDbPromise = null;
    for (const k in _stateCache) delete _stateCache[k];
    for (const k in _peerQueues) delete _peerQueues[k];
    for (const k in _podWrites) delete _podWrites[k];
}
