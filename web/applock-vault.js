// App lock: one random data key encrypts what this app keeps on the device.
// The data key is stored only wrapped, by one or more unlock slots:
//
//   prf         the device's own unlock (fingerprint, face, PIN) through a
//               WebAuthn credential's PRF output; never leaves the authenticator
//   passphrase  Argon2id over a passphrase the user chooses
//   both        the two together: the slot key comes from Argon2id over the
//               passphrase and the PRF output, so neither alone opens it
//
// A vault holds either passphrase and prf slots (either one unlocks) or only
// both slots, one per device unlock (both are needed). Switching between the
// two rewraps the same data key, so sealed stores and the desktop gateway KEK
// stay valid.
//
// Someone holding a seized, powered-off device or a copy of the browser profile
// gets wrapped blobs; without an unlock the stored data stays sealed.
//
// Vault record (stored as is): { v: 1, id, slots: [slot] }
//   slot = { kind: 'prf', id, cred, salt, iv, ct }
//        | { kind: 'passphrase', id, salt, m, t, p, iv, ct }
//        | { kind: 'both', id, cred, salt, m, t, p, iv, ct }
//   both: KEK = HKDF-SHA-384(ikm = Argon2id(passphrase, salt) || PRF output,
//                            salt, info = "proxion-applock-slot:both")
// Argon2id runs as WebAssembly in a Worker where it can, else in JS (same bytes).
import { argon2id } from './argon2-wasm.js';

export const APPLOCK_VERSION = 1;
// RFC 9106 second recommendation (64 MiB, 3 passes); slower devices pay about a second.
export const PASSPHRASE_KDF = Object.freeze({ m: 64 * 1024, t: 3, p: 1 });
const KEY_BYTES = 32, SALT_BYTES = 16, IV_BYTES = 12;
const enc = new TextEncoder(), dec = new TextDecoder();

export function b64u(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function unb64u(value, length = null) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value)) return null;
    try {
        const bin = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4));
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return length == null || out.length === length ? out : null;
    } catch { return null; }
}
const random = n => crypto.getRandomValues(new Uint8Array(n));
const slotAad = (vaultId, slot) => enc.encode(JSON.stringify(['proxion-applock-v1', vaultId, slot.kind, slot.id]));

async function slotKey(secret, salt, kind, usage) {
    const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-384', salt, info: enc.encode('proxion-applock-slot:' + kind) },
        base, { name: 'AES-GCM', length: 256 }, false, [usage]);
}

async function passphraseSecret(passphrase, salt, { m, t, p }, kdf) {
    if (typeof passphrase !== 'string' || !passphrase) throw Error('Empty passphrase');
    const bytes = enc.encode(passphrase.normalize('NFKC'));
    try { return await kdf(bytes, salt, { m, t, p, dkLen: 32 }); } finally { bytes.fill(0); }
}

function kdfParamsOk(slot) {
    return [slot.m, slot.t, slot.p].every(Number.isInteger) && slot.m >= 8 * 1024 && slot.m <= 1024 * 1024 && slot.t >= 1 && slot.t <= 16 && slot.p === 1;
}

function checkPrfOutput(prfOutput) {
    if (!(prfOutput instanceof Uint8Array) || prfOutput.length < 32) throw Error('No PRF output');
}

async function bothSecret(passphrase, salt, params, kdf, prfOutput) {
    const pass = await passphraseSecret(passphrase, salt, params, kdf);
    const out = new Uint8Array(pass.length + prfOutput.length);
    out.set(pass); out.set(prfOutput, pass.length);
    pass.fill(0);
    return out;
}

async function wrapSlot(vault, dataKey, slot, secret) {
    const iv = random(IV_BYTES), salt = unb64u(slot.salt);
    const key = await slotKey(secret, salt, slot.kind, 'encrypt');
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: slotAad(vault.id, slot) }, key, dataKey));
    return { ...slot, iv: b64u(iv), ct: b64u(ct) };
}

async function unwrapSlot(vault, slot, secret) {
    try {
        const iv = unb64u(slot.iv, IV_BYTES), ct = unb64u(slot.ct, KEY_BYTES + 16), salt = unb64u(slot.salt, slot.kind === 'prf' ? 48 : SALT_BYTES);
        if (!iv || !ct || !salt) return null;
        const key = await slotKey(secret, salt, slot.kind, 'decrypt');
        const raw = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: slotAad(vault.id, slot) }, key, ct));
        return raw.length === KEY_BYTES ? raw : null;
    } catch { return null; }
}

export function isVault(vault) {
    return !!vault && vault.v === APPLOCK_VERSION && typeof vault.id === 'string' && Array.isArray(vault.slots) && vault.slots.length > 0;
}

/** A new vault and its data key (raw bytes, kept only in memory by the caller). */
export function newVault() {
    return { vault: { v: APPLOCK_VERSION, id: b64u(random(16)), slots: [] }, dataKey: random(KEY_BYTES) };
}

export async function addPassphraseSlot(vault, dataKey, passphrase, { params = PASSPHRASE_KDF, kdf = argon2id } = {}) {
    const salt = random(SALT_BYTES), { m, t, p } = params;
    const slot = { kind: 'passphrase', id: b64u(random(8)), salt: b64u(salt), m, t, p };
    const wrapped = await wrapSlot(vault, dataKey, slot, await passphraseSecret(passphrase, salt, params, kdf));
    return { ...vault, slots: [...vault.slots.filter(s => s.kind !== 'passphrase'), wrapped] };
}

/** `prfOutput` is the authenticator's PRF result for `slot.salt` (see prfSaltFor). */
export async function addPrfSlot(vault, dataKey, { credentialId, salt, prfOutput }) {
    checkPrfOutput(prfOutput);
    const slot = { kind: 'prf', id: b64u(random(8)), cred: credentialId, salt: b64u(salt) };
    return { ...vault, slots: [...vault.slots.filter(s => !(s.kind === 'prf' && s.cred === credentialId)), await wrapSlot(vault, dataKey, slot, prfOutput)] };
}

export function removeSlot(vault, slotId) {
    const slots = vault.slots.filter(s => s.id !== slotId);
    if (!slots.length) throw Error('The last unlock method cannot be removed');
    return { ...vault, slots };
}

export async function unlockWithPassphrase(vault, passphrase, { kdf = argon2id } = {}) {
    if (!isVault(vault) || typeof passphrase !== 'string' || !passphrase) return null;
    const slot = vault.slots.find(s => s.kind === 'passphrase');
    if (!slot || !kdfParamsOk(slot)) return null;
    const salt = unb64u(slot.salt, SALT_BYTES);
    if (!salt) return null;
    return unwrapSlot(vault, slot, await passphraseSecret(passphrase, salt, slot, kdf));
}

export async function unlockWithPrf(vault, credentialId, prfOutput) {
    if (!isVault(vault) || !(prfOutput instanceof Uint8Array)) return null;
    const slot = vault.slots.find(s => s.kind === 'prf' && s.cred === credentialId);
    return slot ? unwrapSlot(vault, slot, prfOutput) : null;
}

/**
 * Adds a slot that opens only with the passphrase and this credential's PRF
 * output together (replacing an older one for the same credential).
 */
export async function addBothSlot(vault, dataKey, { passphrase, credentialId, prfOutput }, { params = PASSPHRASE_KDF, kdf = argon2id } = {}) {
    checkPrfOutput(prfOutput);
    if (typeof credentialId !== 'string' || !credentialId) throw Error('No credential');
    const salt = random(SALT_BYTES), { m, t, p } = params;
    const slot = { kind: 'both', id: b64u(random(8)), cred: credentialId, salt: b64u(salt), m, t, p };
    const secret = await bothSecret(passphrase, salt, params, kdf, prfOutput);
    try {
        const wrapped = await wrapSlot(vault, dataKey, slot, secret);
        return { ...vault, slots: [...vault.slots.filter(s => !(s.kind === 'both' && s.cred === credentialId)), wrapped] };
    } finally { secret.fill(0); }
}

export async function unlockWithBoth(vault, credentialId, passphrase, prfOutput, { kdf = argon2id } = {}) {
    if (!isVault(vault) || typeof passphrase !== 'string' || !passphrase || !(prfOutput instanceof Uint8Array) || prfOutput.length < 32) return null;
    const slot = vault.slots.find(s => s.kind === 'both' && s.cred === credentialId);
    if (!slot || !kdfParamsOk(slot)) return null;
    const salt = unb64u(slot.salt, SALT_BYTES);
    if (!salt) return null;
    const secret = await bothSecret(passphrase, salt, slot, kdf, prfOutput);
    try { return await unwrapSlot(vault, slot, secret); } finally { secret.fill(0); }
}

/** True when the vault opens only with the passphrase and a device unlock together. */
export function requiresBoth(vault) {
    return isVault(vault) && vault.slots.every(s => s.kind === 'both');
}

/**
 * The same vault (id and data key) holding only both slots, one per device in
 * `devices` ([{ credentialId, prfOutput }]). Refuses an empty list, so the
 * result always has a slot that opens.
 */
export async function toBothSlots(vault, dataKey, passphrase, devices, opts = {}) {
    if (!devices?.length) throw Error('No device unlock');
    let next = { ...vault, slots: [] };
    for (const d of devices) next = await addBothSlot(next, dataKey, { passphrase, ...d }, opts);
    return next;
}

/** The reverse of toBothSlots: one passphrase slot plus a prf slot per device. */
export async function toEitherSlots(vault, dataKey, passphrase, devices, { params = PASSPHRASE_KDF, kdf = argon2id } = {}) {
    if (!devices?.length) throw Error('No device unlock');
    let next = await addPassphraseSlot({ ...vault, slots: [] }, dataKey, passphrase, { params, kdf });
    const salt = await prfSaltFor(vault.id);
    for (const d of devices) next = await addPrfSlot(next, dataKey, { credentialId: d.credentialId, salt, prfOutput: d.prfOutput });
    return next;
}

// ── Sealing stored records with the data key ─────────────────────────────────
// Records are bound to a purpose label and record id, so one sealed value
// cannot be swapped in for another.

export const SEALED_RECORD_PREFIX = 'pxl1.';

export function importDataKey(raw) {
    return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function sealRecord(key, value, purpose, recordId = '') {
    const iv = random(IV_BYTES);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(JSON.stringify(['proxion-applock-record-v1', purpose, recordId])) },
        key, enc.encode(JSON.stringify(value))));
    return SEALED_RECORD_PREFIX + b64u(iv) + '.' + b64u(ct);
}

export function isSealedRecord(value) {
    return typeof value === 'string' && value.startsWith(SEALED_RECORD_PREFIX);
}

export async function openRecord(key, sealed, purpose, recordId = '') {
    if (!isSealedRecord(sealed)) return undefined;
    const [ivText, ctText] = sealed.slice(SEALED_RECORD_PREFIX.length).split('.');
    const iv = unb64u(ivText, IV_BYTES), ct = unb64u(ctText);
    if (!iv || !ct) return undefined;
    try {
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(JSON.stringify(['proxion-applock-record-v1', purpose, recordId])) }, key, ct);
        return JSON.parse(dec.decode(plain));
    } catch { return undefined; }
}

const BYTES_AAD = 'proxion-applock-bytes-v1';

/**
 * What stores use while the app is unlocked, built from the raw data key. Record
 * and tag keys are derived apart (HKDF-SHA-384), so the data key itself is never
 * used for two purposes.
 *   seal / open           JSON values, bound to a purpose and record id
 *   sealBytes / openBytes file bytes, the same binding; output is nonce || ciphertext
 *   tag                   HMAC-SHA-384 of an identifier, for indexes that must
 *                         match equal values without revealing them
 */
export async function createRecordSealer(raw) {
    const base = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
    const derive = (info, algorithm, usages) => crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-384', salt: new Uint8Array(48), info: enc.encode(info) }, base, algorithm, false, usages);
    const recordKey = await derive('proxion-applock-records-v1', { name: 'AES-GCM', length: 256 }, ['encrypt', 'decrypt']);
    const tagKey = await derive('proxion-applock-tags-v1', { name: 'HMAC', hash: 'SHA-384', length: 384 }, ['sign']);
    const bytesAad = (purpose, recordId) => enc.encode(JSON.stringify([BYTES_AAD, purpose, recordId]));
    return Object.freeze({
        seal: (value, purpose, recordId = '') => sealRecord(recordKey, value, purpose, recordId),
        open: (sealed, purpose, recordId = '') => openRecord(recordKey, sealed, purpose, recordId),
        async tag(text) {
            return b64u(new Uint8Array(await crypto.subtle.sign('HMAC', tagKey, enc.encode(String(text)))));
        },
        async sealBytes(bytes, purpose, recordId = '') {
            const iv = random(IV_BYTES);
            const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: bytesAad(purpose, recordId) }, recordKey, bytes));
            const out = new Uint8Array(IV_BYTES + ct.length);
            out.set(iv); out.set(ct, IV_BYTES);
            return out;
        },
        async openBytes(data, purpose, recordId = '') {
            if (!(data instanceof Uint8Array) || data.length < IV_BYTES + 16) return null;
            try {
                return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.subarray(0, IV_BYTES), additionalData: bytesAad(purpose, recordId) },
                    recordKey, data.subarray(IV_BYTES)));
            } catch { return null; }
        },
    });
}

// ── Desktop gateway unlock ───────────────────────────────────────────────────
// The desktop app's gateway vault opens with a key mixed from two factors:
// this App Lock KEK and a device secret in the OS keychain (tauri-app,
// gateway_unlock.rs, which also binds it to the vault id). The data key is
// stable across passphrase and device-unlock changes, so the gateway slot
// never needs rewrapping.
//
//   appLockKek = HKDF-SHA-384(ikm = data key, salt = "proxion-gateway-kek-v1-salt",
//                             info = "proxion-gateway-kek-v1"), 32 bytes

export const GATEWAY_KEK_SALT = 'proxion-gateway-kek-v1-salt';
export const GATEWAY_KEK_INFO = 'proxion-gateway-kek-v1';

export async function deriveGatewayKek(raw) {
    if (!(raw instanceof Uint8Array) || raw.length !== KEY_BYTES) throw Error('No data key');
    const base = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveBits']);
    return new Uint8Array(await crypto.subtle.deriveBits(
        { name: 'HKDF', hash: 'SHA-384', salt: enc.encode(GATEWAY_KEK_SALT), info: enc.encode(GATEWAY_KEK_INFO) }, base, 256));
}

// ── WebAuthn PRF (the device unlock) ─────────────────────────────────────────

export function prfSaltFor(vaultId) {
    return crypto.subtle.digest('SHA-384', enc.encode('proxion-applock-prf:' + vaultId)).then(d => new Uint8Array(d));
}

/** Registers a platform credential with PRF. Returns { credentialId, prfOutput } or null when unsupported. */
export async function enrollDeviceUnlock({ vaultId, rpName = 'Proxion', userName = 'Proxion app lock', credentials = globalThis.navigator?.credentials } = {}) {
    if (!credentials?.create) return null;
    const salt = await prfSaltFor(vaultId);
    const cred = await credentials.create({ publicKey: {
        rp: { name: rpName },
        user: { id: random(16), name: userName, displayName: userName },
        challenge: random(32),
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'discouraged' },
        timeout: 120000,
        extensions: { prf: { eval: { first: salt } } },
    } });
    if (!cred) return null;
    const credentialId = b64u(new Uint8Array(cred.rawId));
    let out = cred.getClientExtensionResults?.()?.prf;
    if (!out?.enabled && !out?.results) return null;
    // Some authenticators enable PRF at creation but only evaluate on assertion.
    const prfOutput = out?.results?.first ? new Uint8Array(out.results.first) : await evaluateDeviceUnlock({ vaultId, credentialId, credentials });
    return prfOutput ? { credentialId, salt, prfOutput } : null;
}

/** Asks the device to unlock (fingerprint, face or PIN) and returns the PRF output, or null. */
export async function evaluateDeviceUnlock({ vaultId, credentialId, credentials = globalThis.navigator?.credentials }) {
    const id = unb64u(credentialId);
    if (!credentials?.get || !id) return null;
    const cred = await credentials.get({ publicKey: {
        challenge: random(32),
        allowCredentials: [{ type: 'public-key', id }],
        userVerification: 'required',
        timeout: 120000,
        extensions: { prf: { eval: { first: await prfSaltFor(vaultId) } } },
    } });
    const first = cred?.getClientExtensionResults?.()?.prf?.results?.first;
    return first ? new Uint8Array(first) : null;
}
