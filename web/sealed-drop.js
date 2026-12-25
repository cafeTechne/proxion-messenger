// Call signals and room peer controls dropped into a contact's pod call inbox,
// sealed to the recipient's X-Wing key. The pod host (and anyone who can list
// the public-Append inbox) sees an opaque blob and its size and time, not the
// SDP, ICE candidates or IP addresses inside.
//
//   { v: 1, type: 'sealed', to, at, kem, iv, ct }
//
// Bound to the recipient's WebID, so a sealed drop cannot be moved to another
// inbox. Who sent it is inside, covered by each signal's own signature checks.
import { MLKEM1024_P384 } from './pq-kem.js';
import { kemEncapsulate } from './pq-wasm.js';

export const SEALED_DROP_TYPE = 'sealed';
const IV_BYTES = 12, MAX_PLAIN = 256 * 1024;
const enc = new TextEncoder(), dec = new TextDecoder();

function b64u(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(value, length = null) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value)) return null;
    try {
        const bin = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4));
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return length == null || out.length === length ? out : null;
    } catch { return null; }
}
const binding = to => enc.encode(JSON.stringify(['proxion-sealed-drop-v1', to]));
async function dropKey(sharedSecret, to, usage) {
    const base = await crypto.subtle.importKey('raw', sharedSecret, 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-384', salt: binding(to), info: enc.encode('proxion-sealed-drop') },
        base, { name: 'AES-GCM', length: 256 }, false, [usage]);
}

export async function sealDrop(body, { to, xwingPub }) {
    const pub = xwingPub instanceof Uint8Array ? xwingPub : unb64u(xwingPub, MLKEM1024_P384.publicKey);
    if (typeof to !== 'string' || !to || !pub) throw Error('Invalid sealed drop');
    const plain = enc.encode(JSON.stringify(body));
    if (plain.length > MAX_PLAIN) throw Error('Sealed drop too large');
    const { cipherText, sharedSecret } = await kemEncapsulate(pub);
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const key = await dropKey(sharedSecret, to, 'encrypt');
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: binding(to) }, key, plain));
    return { v: 1, type: SEALED_DROP_TYPE, to, at: Date.now(), kem: b64u(cipherText), iv: b64u(iv), ct: b64u(ct) };
}

/** The body of a sealed drop for `to`, or null. `decapsulate(kemBytes)` returns the shared secret. */
export async function openDrop(env, { to, decapsulate }) {
    try {
        if (!env || env.v !== 1 || env.type !== SEALED_DROP_TYPE || env.to !== to) return null;
        const kem = unb64u(env.kem, MLKEM1024_P384.cipherText), iv = unb64u(env.iv, IV_BYTES), ct = unb64u(env.ct);
        if (!kem || !iv || !ct || ct.length > MAX_PLAIN + 16) return null;
        const secret = await decapsulate(kem);
        if (!secret) return null;
        const key = await dropKey(secret, to, 'decrypt');
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: binding(to) }, key, ct);
        const body = JSON.parse(dec.decode(plain));
        return body && typeof body === 'object' && body.type !== SEALED_DROP_TYPE ? body : null;
    } catch { return null; }
}

/**
 * Wraps call-inbox I/O so every drop is sealed and every read is opened. A drop
 * to a contact whose X-Wing key cannot be found is refused, not sent in plain.
 * Unsealed signals already in the inbox are still read (older clients).
 */
// Another device of the same WebID may hold the key a drop was sealed to; a
// drop this device cannot open is left for it, and cleared once it is stale.
export const SEALED_DROP_STALE_MS = 10 * 60 * 1000;

export function createSealedDrops({ peerXwing, getSelfWebId, open, now = () => Date.now() }) {
    async function seal(signal, to) {
        const recipient = to || signal?.to_webid;
        if (!recipient) return null;
        const xwingPub = await peerXwing(recipient).catch(() => null);
        if (!xwingPub) return null;
        return sealDrop(signal, { to: recipient, xwingPub });
    }
    function wrap(pod) {
        return {
            ...pod,
            async podDropSignal(root, signal, to) {
                const sealed = await seal(signal, to);
                return sealed ? pod.podDropSignal(root, sealed) : false;
            },
            async podReadSignals() {
                const out = [];
                for (const item of await pod.podReadSignals()) {
                    if (item?.signal?.type !== SEALED_DROP_TYPE) { out.push(item); continue; }
                    const body = await open(item.signal, getSelfWebId()).catch(() => null);
                    const stale = !(now() - Number(item.signal.at) < SEALED_DROP_STALE_MS);
                    if (body || stale) out.push({ ...item, signal: body });
                }
                return out;
            },
        };
    }
    return { seal, wrap, sendDrop: dropFn => async (root, signal, to) => {
        const sealed = await seal(signal, to);
        return sealed ? dropFn(root, sealed) : false;
    } };
}
