// Browser key backup, format v2 (docs/KEY_BACKUP.md). Pure: no DOM, no network,
// no storage. Argon2id is injected (`argon2`, same call shape as argon2-wasm.js:
// (password, salt, { m, t, p, dkLen }) -> Promise<Uint8Array>) so the caller
// decides between the wasm Worker and the JS fallback.
//
//   envelope = {"@type":"ProxionKeyBackup","v":2,"hdr":b64u(H),"ct":b64u(C)}
//   H        = {"v":2,"kdf":{"alg":"argon2id","m":..,"t":..,"p":1,"salt":b64u(16)},
//               "aead":"A256GCM","iv":b64u(12),"secret":"code"|"passphrase"}
//   key      = HKDF-SHA-384(Argon2id(NFKC(secret), salt), salt, "proxion-key-backup-v2")
//   C        = AES-256-GCM(key, iv, plaintext, aad = the exact bytes of H)
//   plaintext = UTF-8 JSON {"v":2,"sections":[...],"pad":"000..."}, exactly one
//               bucket long (16 KiB, 64 KiB, 256 KiB or 1 MiB)
//
// Every failure to open a backup (parse, parameters, wrong secret, tampering,
// truncation, bad plaintext) throws the same KeyBackupError with the same
// message, so the error says nothing about which check failed.

export const KEY_BACKUP_TYPE = 'ProxionKeyBackup';
export const KEY_BACKUP_VERSION = 2;
export const KEY_BACKUP_INFO = 'proxion-key-backup-v2';

// Argon2id memory in KiB, as Argon2 counts it.
export const MIN_KDF = Object.freeze({ m: 64 * 1024, t: 3, p: 1 });
export const MIN_PASSPHRASE_T = 4;
const MAX_M = 1024 * 1024, MAX_T = 16;
export const CODE_KDF = Object.freeze({ m: 64 * 1024, t: 3, p: 1 });
export const PASSPHRASE_KDF = Object.freeze({ m: 64 * 1024, t: 4, p: 1 });

export const BUCKETS = Object.freeze([16 * 1024, 64 * 1024, 256 * 1024, 1024 * 1024]);
const SALT_BYTES = 16, IV_BYTES = 12, KEY_BYTES = 32, TAG_BYTES = 16;
const MAX_HDR_BYTES = 512;
const MAX_ENVELOPE_CHARS = 64 + Math.ceil((BUCKETS[BUCKETS.length - 1] + TAG_BYTES) * 4 / 3) + Math.ceil(MAX_HDR_BYTES * 4 / 3);
const MAX_PASSPHRASE_CHARS = 1024;

// Recovery codes: digits and capitals without lookalikes (0, 1, I, L, O, U),
// the same 30 symbols as recovery.js. 28 symbols = 28 * log2(30) = 137.4 bits.
export const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
export const CODE_GROUPS = 7, CODE_GROUP_LEN = 4;
export const CODE_LENGTH = CODE_GROUPS * CODE_GROUP_LEN;
export const CODE_BITS = CODE_LENGTH * Math.log2(CODE_ALPHABET.length);

export const SECTION_BROWSER_ACCOUNT = 'browser-account';
// X-Wing seeds the account used before "Replace my keys" or a restore, newest
// first, so room key files wrapped to them still open after a restore. Its own
// section, so readers that do not know it keep it as it is.
export const SECTION_RETIRED_XWING = 'browser-retired-xwing';
export const MAX_RETIRED_XWING = 8;
const MAX_SECTIONS = 16, MAX_PEERS = 2000, MAX_URL = 2048, MAX_PEER_ID = 2048;
const ACCOUNT_KEYS = Object.freeze({ ed25519_seed: 32, x25519_priv: 32, xwing_seed: 32, mldsa87_seed: 32 });
const ACCOUNT_PUBS = Object.freeze({ ed25519: 32, x25519: 32, xwing: 1665, mldsa87: 2592 });

const enc = new TextEncoder();
const strictDecoder = new TextDecoder('utf-8', { fatal: true });

export class KeyBackupError extends Error {
    constructor() {
        super('The key backup could not be opened');
        this.name = 'KeyBackupError';
        this.code = 'key-backup-unopenable';
    }
}

// Only after a successful, authenticated decrypt: the backup is fine but belongs
// to another account. Reaching it requires the right secret, so it is no oracle.
export class KeyBackupAccountMismatchError extends Error {
    constructor() {
        super('The key backup belongs to another account');
        this.name = 'KeyBackupAccountMismatchError';
        this.code = 'key-backup-other-account';
    }
}

const fail = () => { throw new KeyBackupError(); };

// ── base64url, canonical only ────────────────────────────────────────────────

export function b64u(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Bytes for a canonical unpadded base64url string, else null (padding, bad
 *  characters, impossible lengths and nonzero trailing bits all fail). */
export function unb64uStrict(value, length = null) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) return null;
    let bin;
    try { bin = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4)); } catch { return null; }
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    if (length != null && out.length !== length) return null;
    return b64u(out) === value ? out : null;
}

// ── recovery codes ───────────────────────────────────────────────────────────

const groupCode = (s) => s.match(new RegExp(`.{${CODE_GROUP_LEN}}`, 'g')).join('-');

/** A new recovery code: `formatted` (XXXX-XXXX-...-XXXX) to show and `normalised`
 *  (28 symbols, no separators), which is what the KDF reads. */
export function generateRecoveryCode() {
    const chars = [];
    const limit = 256 - (256 % CODE_ALPHABET.length); // 240: b % 30 is unbiased below it
    while (chars.length < CODE_LENGTH) {
        const buf = crypto.getRandomValues(new Uint8Array(CODE_LENGTH * 2));
        for (const b of buf) {
            if (chars.length === CODE_LENGTH) break;
            if (b < limit) chars.push(CODE_ALPHABET[b % CODE_ALPHABET.length]);
        }
        buf.fill(0);
    }
    const normalised = chars.join('');
    return { formatted: groupCode(normalised), normalised };
}

/** The 28-symbol form of a typed or pasted code (any case, full-width forms,
 *  spaces, hyphens and other separators allowed), or null if it is not one. */
export function normaliseCode(input) {
    if (typeof input !== 'string' || input.length > 256) return null;
    const stripped = input.normalize('NFKC').toUpperCase().replace(/[\s\-\u2010-\u2015\u2212_.·]/g, '');
    if (stripped.length !== CODE_LENGTH) return null;
    for (const c of stripped) if (!CODE_ALPHABET.includes(c)) return null;
    return stripped;
}

/** XXXX-XXXX-... for display, or null. */
export function formatCode(input) {
    const n = normaliseCode(input);
    return n && groupCode(n);
}

function secretBytes(secret, kind) {
    if (kind === 'code') {
        const n = normaliseCode(secret);
        return n ? enc.encode(n) : null;
    }
    if (kind === 'passphrase') {
        if (typeof secret !== 'string') return null;
        const n = secret.normalize('NFKC');
        return n.length && n.length <= MAX_PASSPHRASE_CHARS ? enc.encode(n) : null;
    }
    return null;
}

// ── header and envelope ──────────────────────────────────────────────────────

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const exactKeys = (obj, keys) => isPlainObject(obj) && Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k));
const intIn = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;

/** Throws (RangeError) unless params meet the v2 minimums for `kind`. */
export function checkKdfParams({ m, t, p } = {}, kind) {
    const tMin = kind === 'passphrase' ? MIN_PASSPHRASE_T : MIN_KDF.t;
    if (!intIn(m, MIN_KDF.m, MAX_M) || !intIn(t, tMin, MAX_T) || p !== 1 || (kind !== 'code' && kind !== 'passphrase')) {
        throw new RangeError('Key backup KDF parameters below the v2 minimums');
    }
    return { m, t, p };
}

// The one serialisation of a header; the parser accepts nothing else.
function headerText({ m, t, p, salt, iv, secret }) {
    return JSON.stringify({ v: KEY_BACKUP_VERSION, kdf: { alg: 'argon2id', m, t, p, salt }, aead: 'A256GCM', iv, secret });
}

/** Strict header parse from its exact bytes. Returns { m, t, p, salt, iv, secret,
 *  bytes } or throws KeyBackupError. */
export function parseHeader(bytes) {
    try {
        if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_HDR_BYTES) fail();
        const text = strictDecoder.decode(bytes);
        const h = JSON.parse(text);
        if (!exactKeys(h, ['v', 'kdf', 'aead', 'iv', 'secret']) || h.v !== KEY_BACKUP_VERSION || h.aead !== 'A256GCM') fail();
        const k = h.kdf;
        if (!exactKeys(k, ['alg', 'm', 't', 'p', 'salt']) || k.alg !== 'argon2id') fail();
        if (h.secret !== 'code' && h.secret !== 'passphrase') fail();
        checkKdfParams(k, h.secret);
        const salt = unb64uStrict(k.salt, SALT_BYTES), iv = unb64uStrict(h.iv, IV_BYTES);
        if (!salt || !iv) fail();
        // Same bytes as the canonical form: no whitespace, reordering or duplicate keys.
        if (headerText({ m: k.m, t: k.t, p: k.p, salt: k.salt, iv: h.iv, secret: h.secret }) !== text) fail();
        return { m: k.m, t: k.t, p: k.p, salt, iv, secret: h.secret, bytes };
    } catch { return fail(); }
}

/** Strict envelope parse. Returns { header, ct } or throws KeyBackupError. */
export function parseEnvelope(envelope) {
    try {
        if (typeof envelope !== 'string' || envelope.length > MAX_ENVELOPE_CHARS) fail();
        const e = JSON.parse(envelope);
        if (!exactKeys(e, ['@type', 'v', 'hdr', 'ct']) || e['@type'] !== KEY_BACKUP_TYPE || e.v !== KEY_BACKUP_VERSION) fail();
        const hdr = unb64uStrict(e.hdr), ct = unb64uStrict(e.ct);
        if (!hdr || !ct || !BUCKETS.includes(ct.length - TAG_BYTES)) fail();
        return { header: parseHeader(hdr), ct };
    } catch { return fail(); }
}

// ── plaintext ────────────────────────────────────────────────────────────────

const isUrl = (v) => {
    if (typeof v !== 'string' || !v || v.length > MAX_URL) return false;
    try { const u = new URL(v); return u.protocol === 'https:' || u.protocol === 'http:'; } catch { return false; }
};
const b64Fields = (obj, spec) => exactKeys(obj, Object.keys(spec)) && Object.entries(spec).every(([k, n]) => unb64uStrict(obj[k], n));

function validPeer(p) {
    const keys = Object.hasOwn(p ?? {}, 'xwing') ? ['x25519', 'xwing', 'verified'] : ['x25519', 'verified'];
    return exactKeys(p, keys) && typeof p.verified === 'boolean' && !!unb64uStrict(p.x25519, 32)
        && (!Object.hasOwn(p, 'xwing') || !!unb64uStrict(p.xwing, ACCOUNT_PUBS.xwing));
}

function validAccountSection(s) {
    const keys = ['type', 'webId', 'podRoot', 'epoch', 'keys', 'pubs'];
    if (!exactKeys(s, Object.hasOwn(s ?? {}, 'peers') ? [...keys, 'peers'] : keys)) return false;
    if (!isUrl(s.webId) || !isUrl(s.podRoot) || !intIn(s.epoch, 0, 2 ** 31)) return false;
    if (!b64Fields(s.keys, ACCOUNT_KEYS) || !b64Fields(s.pubs, ACCOUNT_PUBS)) return false;
    if (Object.hasOwn(s, 'peers')) {
        if (!isPlainObject(s.peers)) return false;
        const ids = Object.keys(s.peers);
        if (ids.length > MAX_PEERS || !ids.every(id => id && id.length <= MAX_PEER_ID && validPeer(s.peers[id]))) return false;
    }
    return true;
}

function validRetiredSection(s) {
    return exactKeys(s, ['type', 'seeds']) && Array.isArray(s.seeds) && s.seeds.length >= 1
        && s.seeds.length <= MAX_RETIRED_XWING && s.seeds.every(seed => !!unb64uStrict(seed, ACCOUNT_KEYS.xwing_seed));
}

// Sections of other types pass through untouched (later additions); each needs
// a string `type`, there is exactly one browser-account section and at most one
// browser-retired-xwing section.
function validSections(sections) {
    if (!Array.isArray(sections) || !sections.length || sections.length > MAX_SECTIONS) return false;
    let accounts = 0, retired = 0;
    for (const s of sections) {
        if (!isPlainObject(s) || typeof s.type !== 'string' || !s.type || s.type.length > 64) return false;
        if (s.type === SECTION_BROWSER_ACCOUNT) {
            if (!validAccountSection(s)) return false;
            accounts++;
        } else if (s.type === SECTION_RETIRED_XWING) {
            if (!validRetiredSection(s) || ++retired > 1) return false;
        }
    }
    return accounts === 1;
}

/** The smallest bucket that holds `sections`, or null when none does. */
export function bucketFor(sections) {
    const base = enc.encode(JSON.stringify({ v: KEY_BACKUP_VERSION, sections, pad: '' })).length;
    return BUCKETS.find(b => b >= base) ?? null;
}

function padPlaintext(sections) {
    const bare = JSON.stringify({ v: KEY_BACKUP_VERSION, sections, pad: '' });
    const size = enc.encode(bare).length, bucket = bucketFor(sections);
    if (bucket == null) throw new RangeError('Key backup contents exceed the largest bucket');
    // pad is ASCII, one byte per character, so the result is exactly `bucket` bytes.
    return enc.encode(JSON.stringify({ v: KEY_BACKUP_VERSION, sections, pad: '0'.repeat(bucket - size) }));
}

function parsePlaintext(bytes) {
    if (!BUCKETS.includes(bytes.length)) fail();
    const p = JSON.parse(strictDecoder.decode(bytes));
    if (!exactKeys(p, ['v', 'sections', 'pad']) || p.v !== KEY_BACKUP_VERSION) fail();
    if (typeof p.pad !== 'string' || !/^0*$/.test(p.pad) || !validSections(p.sections)) fail();
    return { v: KEY_BACKUP_VERSION, sections: p.sections };
}

// ── keys ─────────────────────────────────────────────────────────────────────

async function aesKey(raw, usages) {
    return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM', length: 256 }, false, usages);
}

async function hkdfKey(ikm, salt) {
    const base = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
    return new Uint8Array(await crypto.subtle.deriveBits(
        { name: 'HKDF', hash: 'SHA-384', salt, info: enc.encode(KEY_BACKUP_INFO) }, base, KEY_BYTES * 8));
}

async function runArgon2(argon2, pass, salt, { m, t, p }) {
    if (typeof argon2 !== 'function') throw new TypeError('Key backup needs an Argon2id implementation');
    try {
        const out = await argon2(pass, salt, { m, t, p, dkLen: KEY_BYTES });
        if (!(out instanceof Uint8Array) || out.length !== KEY_BYTES) throw Error('Argon2id gave no key');
        return out;
    } finally { pass.fill(0); }
}

/**
 * Runs the KDF once so the caller can keep the result (sealed) and re-encrypt
 * later without asking for the secret again. Returns { key: 32 raw bytes,
 * kdf: { m, t, p, salt }, secretKind }. The key bytes are the caller's to wipe.
 */
export async function deriveBackupKey({ secret, secretKind, params, argon2 }) {
    const kdf = checkKdfParams(params ?? (secretKind === 'passphrase' ? PASSPHRASE_KDF : CODE_KDF), secretKind);
    const pass = secretBytes(secret, secretKind);
    if (!pass) throw new TypeError(secretKind === 'code' ? 'Not a recovery code' : 'Empty or oversized passphrase');
    const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
    const stretched = await runArgon2(argon2, pass, salt, kdf);
    try { return { key: await hkdfKey(stretched, salt), kdf: { ...kdf, salt }, secretKind }; } finally { stretched.fill(0); }
}

/**
 * Encrypts { sections } into an envelope string. Give either `secret` (with
 * `secretKind`, optional `params`, and `argon2`) or `derived` from
 * deriveBackupKey. Throws ordinary errors for bad input: that is the caller's bug.
 */
export async function encryptBackup({ plaintextObject, secret, secretKind = 'code', params, argon2, derived }) {
    const sections = plaintextObject?.sections;
    if (!validSections(sections)) throw new TypeError('Key backup sections are not valid v2 sections');
    if (plaintextObject.v !== undefined && plaintextObject.v !== KEY_BACKUP_VERSION) throw new TypeError('Key backup plaintext version must be 2');
    const own = !derived;
    const d = derived ?? await deriveBackupKey({ secret, secretKind, params, argon2 });
    checkKdfParams(d.kdf, d.secretKind);
    if (!(d.key instanceof Uint8Array) || d.key.length !== KEY_BYTES || !(d.kdf.salt instanceof Uint8Array) || d.kdf.salt.length !== SALT_BYTES) {
        throw new TypeError('Bad derived key backup key');
    }
    const plain = padPlaintext(sections);
    try {
        const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
        const hdr = enc.encode(headerText({ m: d.kdf.m, t: d.kdf.t, p: d.kdf.p, salt: b64u(d.kdf.salt), iv: b64u(iv), secret: d.secretKind }));
        const key = await aesKey(d.key, ['encrypt']);
        const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: hdr, tagLength: 128 }, key, plain));
        return JSON.stringify({ '@type': KEY_BACKUP_TYPE, v: KEY_BACKUP_VERSION, hdr: b64u(hdr), ct: b64u(ct) });
    } finally {
        plain.fill(0);
        if (own) d.key.fill(0);
    }
}

/**
 * Opens an envelope string. Returns { v: 2, sections }. Any failure to open
 * throws KeyBackupError; with `expectWebId`, a backup of another account throws
 * KeyBackupAccountMismatchError after it has been opened.
 */
export async function decryptBackup({ envelope, secret, argon2, expectWebId }) {
    if (typeof argon2 !== 'function') throw new TypeError('Key backup needs an Argon2id implementation');
    const { header, ct } = parseEnvelope(envelope);
    let plain;
    try {
        const pass = secretBytes(secret, header.secret);
        if (!pass) fail();
        const stretched = await runArgon2(argon2, pass, header.salt, header);
        let raw;
        try { raw = await hkdfKey(stretched, header.salt); } finally { stretched.fill(0); }
        let key;
        try { key = await aesKey(raw, ['decrypt']); } finally { raw.fill(0); }
        plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: header.iv, additionalData: header.bytes, tagLength: 128 }, key, ct));
    } catch { fail(); }
    let result;
    try { result = parsePlaintext(plain); } catch { fail(); } finally { plain.fill(0); }
    if (expectWebId !== undefined) {
        const account = result.sections.find(s => s.type === SECTION_BROWSER_ACCOUNT);
        if (account.webId !== expectWebId) throw new KeyBackupAccountMismatchError();
    }
    return result;
}

/** The browser-account section of an opened backup. */
export const accountSection = (opened) => opened.sections.find(s => s.type === SECTION_BROWSER_ACCOUNT);

/** The retired X-Wing seeds of an opened backup (b64u), or []. */
export const retiredXwingSeeds = (opened) => opened.sections.find(s => s.type === SECTION_RETIRED_XWING)?.seeds || [];

/** A browser-retired-xwing section for up to 8 seeds (b64u), or null when there are none. */
export function retiredXwingSection(seeds) {
    const kept = [...new Set((Array.isArray(seeds) ? seeds : []).filter(seed => unb64uStrict(seed, ACCOUNT_KEYS.xwing_seed)))].slice(0, MAX_RETIRED_XWING);
    return kept.length ? { type: SECTION_RETIRED_XWING, seeds: kept } : null;
}
