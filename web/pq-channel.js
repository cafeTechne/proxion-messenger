// Post-quantum layer for direct-file data channels. WebRTC DTLS uses a classical
// key exchange the page cannot change, so traffic recorded today could be read
// once large quantum computers exist. This wrapper agrees a second key with
// X-Wing (ML-KEM-768 + X25519) inside the already authenticated channel and
// seals every frame with AES-256-GCM under it. A recording of the channel then
// stays unreadable unless ML-KEM itself is broken.
//
// Handshake (the downloader speaks first):
//   recipient -> sender   "PXQ1" || X-Wing public key (1216 bytes)
//   sender    -> recipient "PXQ2" || X-Wing ciphertext (1120 bytes)
// Keys: HKDF-SHA-384(shared secret, salt = SHA-384(binding || pk || ct)), one per
// direction. Frames: "PXE1" || AES-GCM(nonce = 64-bit counter, aad = direction),
// plaintext = type byte (0 binary, 1 text) || data. Counters must arrive in order;
// any failure closes the channel.
//
// The wrapper presents the RTCDataChannel surface the sessions use. `open` fires
// only after the handshake; `bufferedAmount` includes frames still being sealed.
import { MLKEM1024_P384 } from './pq-kem.js';
import { kemKeyPair, kemEncapsulate, kemDecapsulate } from './pq-wasm.js';

export const PQ_PROTOCOL_SUFFIX = '+pq1';
const MAGIC = { pk: 0x50585131, ct: 0x50585132, frame: 0x50584531 }; // PXQ1 PXQ2 PXE1
const MAX_RAW_MESSAGE = 256 * 1024 + 64;
const enc = new TextEncoder(), dec = new TextDecoder('utf-8', { fatal: true });

const tagged = (magic, body) => {
    const out = new Uint8Array(4 + body.length);
    new DataView(out.buffer).setUint32(0, magic);
    out.set(body, 4);
    return out.buffer;
};
const magicOf = value => value instanceof ArrayBuffer && value.byteLength >= 4 ? new DataView(value).getUint32(0) : null;
const nonceFor = counter => {
    const nonce = new Uint8Array(12);
    new DataView(nonce.buffer).setBigUint64(4, BigInt(counter));
    return nonce;
};

async function deriveKeys(sharedSecret, binding, publicKey, cipherText) {
    const salt = new Uint8Array(await crypto.subtle.digest('SHA-384', new Uint8Array([...binding, ...publicKey, ...cipherText])));
    const ikm = await crypto.subtle.importKey('raw', sharedSecret, 'HKDF', false, ['deriveKey']);
    const key = info => crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-384', salt, info: enc.encode(info) },
        ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    return { toRecipient: await key('proxion direct file pq v1 sender->recipient'), toSender: await key('proxion direct file pq v1 recipient->sender') };
}

/**
 * Wraps `raw` (an RTCDataChannel). `role` is 'sender' (holds the file) or
 * 'recipient'. `binding` names the session (label, offer and session ids) so a
 * key cannot be replayed into another transfer.
 */
export function wrapPqChannel(raw, { role, binding }) {
    if (role !== 'sender' && role !== 'recipient') throw Error('Invalid PQ channel role');
    const bindingBytes = enc.encode(String(binding));
    const events = new EventTarget();
    let state = 'handshake', keys = null, keyPair = null, sendCounter = 0, receiveCounter = 0;
    let pendingBytes = 0, sendChain = Promise.resolve(), receiveChain = Promise.resolve(), threshold = 0;
    const AAD = { sender: new Uint8Array([1]), recipient: new Uint8Array([2]) };
    const sealKey = () => role === 'sender' ? keys.toRecipient : keys.toSender;
    const openKey = () => role === 'sender' ? keys.toSender : keys.toRecipient;
    const peerRole = role === 'sender' ? 'recipient' : 'sender';

    const wrapper = {
        get label() { return raw.label; },
        get protocol() { return raw.protocol; },
        get ordered() { return raw.ordered; },
        get maxRetransmits() { return raw.maxRetransmits; },
        get maxPacketLifeTime() { return raw.maxPacketLifeTime; },
        get readyState() { return state === 'open' ? raw.readyState : state === 'closed' ? 'closed' : raw.readyState === 'open' ? 'connecting' : raw.readyState; },
        get bufferedAmount() { return (raw.bufferedAmount || 0) + pendingBytes; },
        get bufferedAmountLowThreshold() { return threshold; },
        set bufferedAmountLowThreshold(value) { threshold = value; raw.bufferedAmountLowThreshold = value; },
        binaryType: 'arraybuffer',
        quantumSafe: true,
        onopen: null, onmessage: null, onclose: null, onerror: null,
        addEventListener: (type, fn, options) => events.addEventListener(type, fn, options),
        removeEventListener: (type, fn, options) => events.removeEventListener(type, fn, options),
        send(data) {
            if (state !== 'open') throw Error('PQ channel not open');
            const isText = typeof data === 'string';
            const body = isText ? enc.encode(data) : new Uint8Array(data instanceof ArrayBuffer ? data : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
            const plain = new Uint8Array(1 + body.length);
            plain[0] = isText ? 1 : 0; plain.set(body, 1);
            const counter = sendCounter++;
            pendingBytes += plain.length;
            sendChain = sendChain.then(async () => {
                if (state !== 'open') return;
                const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonceFor(counter), additionalData: AAD[role] }, sealKey(), plain));
                pendingBytes -= plain.length;
                if (state !== 'open') return;
                raw.send(tagged(MAGIC.frame, sealed));
                lowCheck();
            }).catch(() => fail());
        },
        close() { if (state !== 'closed') { state = 'closed'; try { raw.close(); } catch { /* Closed. */ } } },
    };
    const emit = (type, init = {}) => {
        const event = Object.assign(new Event(type), init);
        const handler = wrapper['on' + type];
        if (typeof handler === 'function') handler.call(wrapper, event);
        events.dispatchEvent(event);
    };
    const lowCheck = () => { if (state === 'open' && wrapper.bufferedAmount <= threshold) emit('bufferedamountlow'); };
    function fail() {
        if (state === 'closed') return;
        state = 'closed';
        try { raw.close(); } catch { /* Closed. */ }
        emit('error'); emit('close');
    }

    raw.binaryType = 'arraybuffer';
    raw.addEventListener?.('bufferedamountlow', lowCheck);
    let starting = false;
    const start = async () => {
        if (role !== 'recipient' || state !== 'handshake' || keyPair || starting) return;
        starting = true;
        try {
            const pair = await kemKeyPair();
            if (state !== 'handshake') return;
            keyPair = pair;
            raw.send(tagged(MAGIC.pk, keyPair.publicKey));
        } catch { fail(); }
    };
    raw.onopen = start;
    // A received channel can already be open when it is handed over.
    if (raw.readyState === 'open') queueMicrotask(start);
    raw.onclose = () => { if (state !== 'closed') { state = 'closed'; emit('close'); } };
    raw.onerror = () => fail();
    raw.onmessage = event => {
        const value = event.data;
        if (!(value instanceof ArrayBuffer) || value.byteLength > MAX_RAW_MESSAGE) { fail(); return; }
        receiveChain = receiveChain.then(() => receive(value)).catch(() => fail());
    };

    async function receive(value) {
        if (state === 'closed') return;
        const magic = magicOf(value), body = new Uint8Array(value, 4);
        if (state === 'handshake') {
            if (role === 'sender' && magic === MAGIC.pk && body.length === MLKEM1024_P384.publicKey) {
                const publicKey = body.slice();
                const { cipherText, sharedSecret } = await kemEncapsulate(publicKey);
                keys = await deriveKeys(sharedSecret, bindingBytes, publicKey, cipherText);
                if (state !== 'handshake') return;
                raw.send(tagged(MAGIC.ct, cipherText));
                state = 'open'; emit('open'); return;
            }
            if (role === 'recipient' && keyPair && magic === MAGIC.ct && body.length === MLKEM1024_P384.cipherText) {
                const cipherText = body.slice();
                const sharedSecret = await kemDecapsulate(cipherText, keyPair.secretKey);
                keys = await deriveKeys(sharedSecret, bindingBytes, keyPair.publicKey, cipherText);
                keyPair = null;
                if (state !== 'handshake') return;
                state = 'open'; emit('open'); return;
            }
            fail(); return;
        }
        if (state !== 'open' || magic !== MAGIC.frame) { fail(); return; }
        const counter = receiveCounter++;
        const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonceFor(counter), additionalData: AAD[peerRole] }, openKey(), body));
        if (state !== 'open' || plain.length < 1 || plain[0] > 1) { fail(); return; }
        const data = plain[0] === 1 ? dec.decode(plain.subarray(1)) : plain.slice(1).buffer;
        emit('message', { data });
    }
    return wrapper;
}

/** The data-channel protocol for a session, with the PQ suffix when both sides use it. */
export const pqProtocol = (protocol, pq) => pq ? protocol + PQ_PROTOCOL_SUFFIX : protocol;
