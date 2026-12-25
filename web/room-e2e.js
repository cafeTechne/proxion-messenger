// Room end-to-end encryption (format and crypto only; no I/O).
//
// A room has numbered epochs. The host creates a 32-byte epoch key and wraps it
// to every member device with X-Wing (ML-KEM-768 + X25519), so a pod host or
// gateway that stores the wraps cannot open them, now or with a future quantum
// computer. Messages are AES-256-GCM under a key derived from the epoch key; the
// associated data binds room, epoch, message ID and sender, so a ciphertext
// cannot be replayed under another identity or in another room. Authorship
// signatures stay outside, over the ciphertext.
import { MLKEM1024_P384 } from './pq-kem.js';
import { kemEncapsulate, kemDecapsulate } from './pq-wasm.js';

export const ROOM_E2E_VERSION = 1;
export const ROOM_E2E_PREFIX = '[proxion-room-e2e:v1]';
export const ROOM_HISTORY = Object.freeze(['from_join', 'shared']);
const KEY_BYTES = 32, IV_BYTES = 12, MAX_PLAINTEXT = 256 * 1024;
const enc = new TextEncoder(), dec = new TextDecoder();

function b64u(bytes) {
    let raw = '';
    for (let i = 0; i < bytes.length; i += 0x8000) raw += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(text, length) {
    if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) return null;
    try {
        const raw = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - text.length % 4) % 4));
        const bytes = Uint8Array.from(raw, ch => ch.charCodeAt(0));
        return length === undefined || bytes.length === length ? bytes : null;
    } catch { return null; }
}
const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 2048;
const validEpoch = value => Number.isSafeInteger(value) && value >= 0;

async function hkdfKey(secret, salt, info, usage) {
    const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-384', salt: enc.encode(salt), info: enc.encode(info) },
        base, { name: 'AES-GCM', length: 256 }, false, usage);
}

/** Room settings chosen by the host at creation. Encryption is on unless turned off. */
export function roomE2eSettings({ e2e = true, history = 'from_join' } = {}) {
    if (typeof e2e !== 'boolean' || !ROOM_HISTORY.includes(history)) throw Error('Invalid room encryption settings');
    return Object.freeze({ e2e, history });
}

export function createRoomEpochKey() { return crypto.getRandomValues(new Uint8Array(KEY_BYTES)); }

const wrapBinding = (roomId, epoch, device) => JSON.stringify(['proxion-room-key-v1', roomId, epoch, device]);

/** Wraps an epoch key to one member device's X-Wing public key. */
export async function wrapRoomKey({ roomId, epoch, key, device, xwingPub }) {
    if (!validId(roomId) || !validEpoch(epoch) || !validId(device) || !(key instanceof Uint8Array) || key.length !== KEY_BYTES) throw Error('Invalid room key wrap');
    const pub = xwingPub instanceof Uint8Array ? xwingPub : unb64u(xwingPub, MLKEM1024_P384.publicKey);
    if (!pub) throw Error('Invalid room KEM public key');
    const { cipherText, sharedSecret } = await kemEncapsulate(pub);
    const binding = wrapBinding(roomId, epoch, device), iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const kek = await hkdfKey(sharedSecret, binding, 'proxion-room-key-wrap', ['encrypt']);
    const wrapped = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(binding) }, kek, key));
    return { v: ROOM_E2E_VERSION, room: roomId, epoch, to: device, kem: b64u(cipherText), iv: b64u(iv), key: b64u(wrapped) };
}

/**
 * The epoch key from a wrap addressed to this device, or null. The device key is
 * a loaded key's `decapsulate(cipherText)` or its 32-byte seed `xwingSecret`.
 */
export async function unwrapRoomKey(wrap, { roomId, epoch, device, xwingSecret, decapsulate = null }) {
    try {
        if (!wrap || wrap.v !== ROOM_E2E_VERSION || wrap.room !== roomId || wrap.epoch !== epoch || wrap.to !== device) return null;
        const kem = unb64u(wrap.kem, MLKEM1024_P384.cipherText), iv = unb64u(wrap.iv, IV_BYTES), wrapped = unb64u(wrap.key, KEY_BYTES + 16);
        if (!kem || !iv || !wrapped) return null;
        const binding = wrapBinding(roomId, epoch, device);
        const secret = decapsulate ? await decapsulate(kem) : await kemDecapsulate(kem, xwingSecret);
        const kek = await hkdfKey(secret, binding, 'proxion-room-key-wrap', ['decrypt']);
        const key = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(binding) }, kek, wrapped));
        return key.length === KEY_BYTES ? key : null;
    } catch { return null; }
}

const messageData = (roomId, epoch, messageId, sender) => enc.encode(JSON.stringify(['proxion-room-msg-v1', roomId, epoch, messageId, sender]));
const messageKey = (key, roomId, usage) => hkdfKey(key, 'proxion-room-msg-v1', roomId, usage);

/** Encrypts a message body (any JSON value) into room message content. */
export async function encryptRoomMessage({ roomId, epoch, key, messageId, sender, body }) {
    if (!validId(roomId) || !validEpoch(epoch) || !validId(messageId) || !validId(sender) || !(key instanceof Uint8Array) || key.length !== KEY_BYTES) throw Error('Invalid room message');
    const plain = enc.encode(JSON.stringify(body));
    if (plain.length > MAX_PLAINTEXT) throw Error('Room message too large');
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: messageData(roomId, epoch, messageId, sender) },
        await messageKey(key, roomId, ['encrypt']), plain));
    return ROOM_E2E_PREFIX + JSON.stringify({ epoch, iv: b64u(iv), ct: b64u(ct) });
}

/** Parses encrypted room content; null when it is not room-encrypted. */
export function parseRoomE2eContent(content) {
    if (typeof content !== 'string' || !content.startsWith(ROOM_E2E_PREFIX) || content.length > MAX_PLAINTEXT * 2) return null;
    try {
        const value = JSON.parse(content.slice(ROOM_E2E_PREFIX.length));
        if (!value || Object.keys(value).sort().join() !== 'ct,epoch,iv' || !validEpoch(value.epoch)
            || !unb64u(value.iv, IV_BYTES) || !unb64u(value.ct)) return null;
        return value;
    } catch { return null; }
}

/** The message body, or null when the key is missing, wrong or the content was altered. */
export async function decryptRoomMessage(content, { roomId, messageId, sender, keyFor }) {
    const value = parseRoomE2eContent(content);
    if (!value) return null;
    const key = await keyFor(value.epoch);
    if (!(key instanceof Uint8Array) || key.length !== KEY_BYTES) return null;
    try {
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64u(value.iv, IV_BYTES), additionalData: messageData(roomId, value.epoch, messageId, sender) },
            await messageKey(key, roomId, ['decrypt']), unb64u(value.ct));
        return JSON.parse(dec.decode(plain));
    } catch { return null; }
}

/** Epochs a newly added device may read: the current one, or all with shared history. */
export function epochsForNewMember(current, history) {
    if (!validEpoch(current) || !ROOM_HISTORY.includes(history)) throw Error('Invalid room epoch');
    return history === 'shared' ? Array.from({ length: current + 1 }, (_, i) => i) : [current];
}
