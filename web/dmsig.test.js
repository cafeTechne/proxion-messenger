import { describe, it, expect } from 'vitest';
import { canonicalDmBytes, signDm, verifyDmSig, didToEd25519Pub, signFanout, verifyFanoutSig } from './dmsig.js';

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58encode(bytes) {
    let zeros = 0; while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
    const digits = [0];
    for (let i = zeros; i < bytes.length; i++) {
        let carry = bytes[i];
        for (let j = 0; j < digits.length; j++) { carry += digits[j] << 8; digits[j] = carry % 58; carry = (carry / 58) | 0; }
        while (carry > 0) { digits.push(carry % 58); carry = (carry / 58) | 0; }
    }
    let s = ''; for (let k = 0; k < zeros; k++) s += '1';
    for (let q = digits.length - 1; q >= 0; q--) s += B58[digits[q]];
    return s;
}
function didFromPub(pub) {
    const mc = new Uint8Array(2 + pub.length); mc[0] = 0xed; mc[1] = 0x01; mc.set(pub, 2);
    return 'did:key:z' + b58encode(mc);
}
async function makeIdentity() {
    const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    return { priv: kp.privateKey, did: didFromPub(rawPub) };
}

const env = {
    from_webid: 'https://alice.pod/profile/card#me', message_id: 'm1', content: 'CIPHER',
    nonce: 'N', msg_num: 3, pn: 1, ratchet_pub: 'RP', x25519_pub: 'XP', timestamp: '2026-01-01T00:00:00Z',
};

describe('dmsig', () => {
    it('round-trips: a signed envelope verifies', async () => {
        const id = await makeIdentity();
        const s = await signDm(env, id.priv, id.did);
        expect(s.signer).toBe(id.did);
        expect(typeof s.sig).toBe('string');
        expect(await verifyDmSig({ ...env, ...s })).toBe(true);
    });

    it('rejects a tampered ciphertext', async () => {
        const id = await makeIdentity();
        const s = await signDm(env, id.priv, id.did);
        expect(await verifyDmSig({ ...env, ...s, content: 'TAMPERED' })).toBe(false);
    });

    it('rejects a swapped from_webid (the spoofing case)', async () => {
        const id = await makeIdentity();
        const s = await signDm(env, id.priv, id.did);
        expect(await verifyDmSig({ ...env, ...s, from_webid: 'https://mallory.pod/profile/card#me' })).toBe(false);
    });

    it('rejects when signer did does not match the signing key', async () => {
        const id = await makeIdentity();
        const other = await makeIdentity();
        const s = await signDm(env, id.priv, id.did);
        expect(await verifyDmSig({ ...env, ...s, signer: other.did })).toBe(false);
    });

    it('returns false for an unsigned or malformed envelope', async () => {
        expect(await verifyDmSig(env)).toBe(false);
        expect(await verifyDmSig({ ...env, signer: 'not-a-did', sig: 'x' })).toBe(false);
    });

    it('signDm returns null without a key', async () => {
        expect(await signDm(env, null, 'did:key:zabc')).toBe(null);
    });

    it('didToEd25519Pub yields 32 bytes for a real key', async () => {
        const id = await makeIdentity();
        expect(didToEd25519Pub(id.did).length).toBe(32);
    });

    it('canonicalDmBytes is deterministic and field-order fixed', () => {
        expect(Array.from(canonicalDmBytes(env))).toEqual(Array.from(canonicalDmBytes({ ...env })));
        // a different field value changes the bytes
        expect(Array.from(canonicalDmBytes(env))).not.toEqual(Array.from(canonicalDmBytes({ ...env, message_id: 'm2' })));
    });
});

// Envelope carrying the fields added to the signed set (e2e, reply_to_id,
// from_display_name) so tampering with any of them fails verification.
const envFull = {
    ...env, e2e: true, reply_to_id: 'r7', from_display_name: 'Alice',
};

describe('dmsig new signed fields (e2e, reply_to_id, from_display_name)', () => {
    it('round-trips an envelope with the new fields', async () => {
        const id = await makeIdentity();
        const s = await signDm(envFull, id.priv, id.did);
        expect(await verifyDmSig({ ...envFull, ...s })).toBe(true);
    });

    it('rejects a tampered reply_to_id', async () => {
        const id = await makeIdentity();
        const s = await signDm(envFull, id.priv, id.did);
        expect(await verifyDmSig({ ...envFull, ...s, reply_to_id: 'r-evil' })).toBe(false);
    });

    it('rejects a flipped e2e flag', async () => {
        const id = await makeIdentity();
        const s = await signDm(envFull, id.priv, id.did);
        expect(await verifyDmSig({ ...envFull, ...s, e2e: false })).toBe(false);
    });

    it('rejects a tampered from_display_name', async () => {
        const id = await makeIdentity();
        const s = await signDm(envFull, id.priv, id.did);
        expect(await verifyDmSig({ ...envFull, ...s, from_display_name: 'Mallory' })).toBe(false);
    });
});

describe('dmsig 4-byte length prefix', () => {
    it('signs and verifies a field ≥ 64KiB (no 2-byte truncation)', async () => {
        const id = await makeIdentity();
        const big = { ...envFull, content: 'x'.repeat(70000) };
        const s = await signDm(big, id.priv, id.did);
        expect(await verifyDmSig({ ...big, ...s })).toBe(true);
        // A change past the 2-byte boundary is still detected (proves full-length hashing).
        const flipped = { ...big, content: 'y' + 'x'.repeat(69999) };
        expect(await verifyDmSig({ ...flipped, ...s })).toBe(false);
    });
});

// Reproduce a pre-R110 signature: legacy field list, 2-byte length prefix. The
// deprecation shim in verify must still accept it.
const LEGACY_DM_FIELDS = ['from_webid', 'message_id', 'content', 'nonce', 'msg_num', 'pn', 'ratchet_pub', 'x25519_pub', 'timestamp'];
const LEGACY_FANOUT_FIELDS = ['from_webid', 'message_id', 'to_device_id', 'content', 'nonce', 'msg_num', 'pn', 'ratchet_pub', 'x25519_pub'];
const _ENC = new TextEncoder();
function legacyCanonical(fields, obj) {
    const parts = fields.map((k) => _ENC.encode(obj && obj[k] != null ? String(obj[k]) : ''));
    const chunks = parts.map((p) => {
        const c = new Uint8Array(2 + p.length);
        c[0] = (p.length >> 8) & 0xff; c[1] = p.length & 0xff; c.set(p, 2);
        return c;
    });
    const total = chunks.reduce((a, c) => a + c.length, 0) + (chunks.length - 1);
    const out = new Uint8Array(total);
    let off = 0;
    chunks.forEach((c, i) => { if (i > 0) out[off++] = 0x7c; out.set(c, off); off += c.length; });
    return out;
}
function _b64(bytes) { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); }

describe('dmsig legacy-signature shim', () => {
    it('accepts a signature produced under the legacy 2-byte scheme', async () => {
        const id = await makeIdentity();
        // A genuine pre-R110 envelope carries none of the current-only fields.
        const bytes = legacyCanonical(LEGACY_DM_FIELDS, env);
        const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', id.priv, bytes));
        expect(await verifyDmSig({ ...env, signer: id.did, sig: _b64(sig) })).toBe(true);
    });

    it('rejects a legacy signature when a current-only field is present (no downgrade)', async () => {
        // Sign only the legacy fields, then add a current-only field to the
        // envelope. A real legacy signer never populated these, so the legacy
        // fallback must be refused rather than letting an attacker add a spoofed
        // display name / reply target / e2e flag that still verifies.
        const id = await makeIdentity();
        const bytes = legacyCanonical(LEGACY_DM_FIELDS, env);
        const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', id.priv, bytes));
        expect(await verifyDmSig({ ...env, from_display_name: 'Mallory', signer: id.did, sig: _b64(sig) })).toBe(false);
        expect(await verifyDmSig({ ...env, reply_to_id: 'r-evil', signer: id.did, sig: _b64(sig) })).toBe(false);
        expect(await verifyDmSig({ ...env, e2e: true, signer: id.did, sig: _b64(sig) })).toBe(false);
    });

    it('accepts a legacy-signed fanout copy', async () => {
        const id = await makeIdentity();
        const fEnv = {
            from_webid: 'https://alice.pod/profile/card#me', message_id: 'm1', to_device_id: 'bob-A',
            payload: { content: 'CIPHER', nonce: 'N', msg_num: 2, pn: 0, ratchet_pub: 'RP', x25519_pub: 'XP' },
        };
        const p = fEnv.payload;
        const bytes = legacyCanonical(LEGACY_FANOUT_FIELDS, {
            from_webid: fEnv.from_webid, message_id: fEnv.message_id, to_device_id: fEnv.to_device_id,
            content: p.content, nonce: p.nonce, msg_num: p.msg_num, pn: p.pn, ratchet_pub: p.ratchet_pub, x25519_pub: p.x25519_pub,
        });
        const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', id.priv, bytes));
        expect(await verifyFanoutSig({ ...fEnv, signer: id.did, sig: _b64(sig) })).toBe(true);
    });

    it('rejects a legacy-signed fanout copy once the payload carries e2e (no downgrade)', async () => {
        // The legacy fanout canonical omits payload.e2e, so without the guard an
        // attacker could add or flip it on a legacy-signed copy and still verify.
        const id = await makeIdentity();
        const fEnv = {
            from_webid: 'https://alice.pod/profile/card#me', message_id: 'm1', to_device_id: 'bob-A',
            payload: { content: 'CIPHER', nonce: 'N', msg_num: 2, pn: 0, ratchet_pub: 'RP', x25519_pub: 'XP' },
        };
        const p = fEnv.payload;
        const bytes = legacyCanonical(LEGACY_FANOUT_FIELDS, {
            from_webid: fEnv.from_webid, message_id: fEnv.message_id, to_device_id: fEnv.to_device_id,
            content: p.content, nonce: p.nonce, msg_num: p.msg_num, pn: p.pn, ratchet_pub: p.ratchet_pub, x25519_pub: p.x25519_pub,
        });
        const sig = _b64(new Uint8Array(await crypto.subtle.sign('Ed25519', id.priv, bytes)));
        expect(await verifyFanoutSig({ ...fEnv, signer: id.did, sig })).toBe(true);
        for (const e2e of [true, false, 'x']) {
            expect(await verifyFanoutSig({ ...fEnv, payload: { ...p, e2e }, signer: id.did, sig })).toBe(false);
        }
    });

    it('a current-scheme fanout copy carrying e2e still verifies, and e2e is bound', async () => {
        const id = await makeIdentity();
        const fEnv = {
            from_webid: 'https://alice.pod/profile/card#me', message_id: 'm1', to_device_id: 'bob-A',
            payload: { content: 'CIPHER', nonce: 'N', msg_num: 2, pn: 0, ratchet_pub: 'RP', x25519_pub: 'XP', e2e: true },
        };
        const s = await signFanout(fEnv, id.priv, id.did);
        expect(await verifyFanoutSig({ ...fEnv, ...s })).toBe(true);
        expect(await verifyFanoutSig({ ...fEnv, ...s, payload: { ...fEnv.payload, e2e: false } })).toBe(false);
    });

    it('still rejects a truly bad signature under both schemes', async () => {
        const id = await makeIdentity();
        const other = await makeIdentity();
        const bytes = legacyCanonical(LEGACY_DM_FIELDS, envFull);
        const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', id.priv, bytes));
        expect(await verifyDmSig({ ...envFull, signer: other.did, sig: _b64(sig) })).toBe(false);
    });

    // A field ≥ 64KiB wraps the legacy 2-byte length header and makes the legacy
    // canonical bytes ambiguous, so the shim must refuse the legacy path for it —
    // even a signature that the (equally-truncating) legacy scheme would produce
    // must not verify. The 4-byte primary path already handles such fields (above).
    it('rejects a legacy-signed oversized (≥64KiB) field', async () => {
        const id = await makeIdentity();
        const big = { ...envFull, content: 'x'.repeat(70000) };
        const bytes = legacyCanonical(LEGACY_DM_FIELDS, big);
        const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', id.priv, bytes));
        expect(await verifyDmSig({ ...big, signer: id.did, sig: _b64(sig) })).toBe(false);
    });
});

describe('dmsig fanout', () => {
    const fEnv = {
        v: 1, kind: 'fanout', from_webid: 'https://alice.pod/profile/card#me', message_id: 'm1', to_device_id: 'bob-A',
        payload: { content: 'CIPHER', nonce: 'N', msg_num: 2, pn: 0, ratchet_pub: 'RP', x25519_pub: 'XP' },
    };

    it('round-trips a signed fanout copy', async () => {
        const id = await makeIdentity();
        const s = await signFanout(fEnv, id.priv, id.did);
        expect(await verifyFanoutSig({ ...fEnv, ...s })).toBe(true);
    });

    it('rejects a tampered fanout ciphertext', async () => {
        const id = await makeIdentity();
        const s = await signFanout(fEnv, id.priv, id.did);
        const tampered = { ...fEnv, ...s, payload: { ...fEnv.payload, content: 'X' } };
        expect(await verifyFanoutSig(tampered)).toBe(false);
    });

    it('rejects a fanout copy redirected to another device (to_device_id bound)', async () => {
        const id = await makeIdentity();
        const s = await signFanout(fEnv, id.priv, id.did);
        expect(await verifyFanoutSig({ ...fEnv, ...s, to_device_id: 'mallory-Z' })).toBe(false);
    });
});

it('rejects extra bytes after an Ed25519 public key instead of accepting a DID alias', () => {
    const bytes = new Uint8Array(35); bytes[0]=0xed; bytes[1]=1; bytes.fill(7,2);
    expect(() => didToEd25519Pub('did:key:z'+b58encode(bytes))).toThrow();
});

it('treats JSON field objects that cannot stringify as invalid signatures', async () => {
    const malformed={...env,content:{toString:0,valueOf:0}};
    await expect(verifyDmSig(malformed)).resolves.toBe(false);
    await expect(verifyFanoutSig({...malformed,payload:{content:{toString:0,valueOf:0}}})).resolves.toBe(false);
});

it('contains malformed room proofs, snapshots and changes at verification boundaries', async () => {
    const api = await import('./dmsig.js');
    const invalid = { toString: 0, valueOf: 0 };
    for (const [name, value] of [
        ['verifyLongChatProof', { content: invalid }],
        ['verifyLongChatDeleteProof', { iri: invalid }],
        ['verifyLongChatReactionProof', { emoji: invalid }],
        ['verifyLongChatCancelProof', { action: invalid }],
        ['verifyLongChatChange', null],
        ['verifyRoomPins', { pins: null }],
        ['verifyFriendIntent', null],
    ]) await expect(api[name](value, 'invalid')).resolves.toBeNull();
});

describe('post-quantum handshake field', () => {
    it('signs kem only when present, leaving every other envelope byte-identical', async () => {
        const { canonicalDmBytes, canonicalFanoutBytes } = await import('./dmsig.js');
        const env = { from_webid: 'https://a.example/#me', message_id: 'm1', content: 'c', nonce: 'n', msg_num: 0, pn: 0, ratchet_pub: 'r', x25519_pub: 'x', e2e: true, timestamp: 't' };
        const base = canonicalDmBytes(env);
        expect(canonicalDmBytes({ ...env, kem: undefined })).toEqual(base);
        const withKem = canonicalDmBytes({ ...env, kem: 'K1' });
        expect(withKem).not.toEqual(base);
        expect(canonicalDmBytes({ ...env, kem: 'K2' })).not.toEqual(withKem);
        const fan = { from_webid: 'w', message_id: 'm', to_device_id: 'd', payload: { content: 'c', nonce: 'n', msg_num: 0, pn: 0, ratchet_pub: 'r', x25519_pub: 'x', e2e: true } };
        const fanBase = canonicalFanoutBytes(fan);
        expect(canonicalFanoutBytes({ ...fan, payload: { ...fan.payload, kem: 'K1' } })).not.toEqual(fanBase);
        expect(canonicalFanoutBytes({ ...fan, payload: { ...fan.payload } })).toEqual(fanBase);
        for (const field of ['pq_pub', 'pq_ct', 'pq_ref']) {
            expect(canonicalDmBytes({ ...env, [field]: 'X' })).not.toEqual(base);
            expect(canonicalFanoutBytes({ ...fan, payload: { ...fan.payload, [field]: 'X' } })).not.toEqual(fanBase);
        }
    });
});

describe('hybrid ML-DSA envelope signatures', () => {
    it('adds a pq_sig over the same canonical bytes and verifies it', async () => {
        const { signDm, verifyEnvelopePqSig, canonicalDmBytes } = await import('./dmsig.js');
        const { mldsa87KeyPair, mldsa87Sign, mldsa87Verify } = await import('./pq-sign.js');
        const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify']);
        const { publicKey, secretKey } = mldsa87KeyPair();
        const b64u = bytes => Buffer.from(bytes).toString('base64url');
        const env = { from_webid: 'https://a.example/#me', message_id: 'm', content: 'c', nonce: 'n', msg_num: 0, pn: 0, ratchet_pub: 'r', x25519_pub: 'x', e2e: true, timestamp: 't' };
        const signed = await signDm(env, kp.privateKey, 'did:key:z6Mktest', { pqSign: bytes => b64u(mldsa87Sign(secretKey, bytes, 'proxion-dm-envelope-v1')) });
        expect(signed.pq_sig).toBeTruthy();
        const full = { ...env, ...signed };
        const check = (pub, bytes, sig) => mldsa87Verify(pub, bytes, sig, 'proxion-dm-envelope-v1');
        expect(await verifyEnvelopePqSig(full, b64u(publicKey), check)).toBe(true);
        expect(await verifyEnvelopePqSig({ ...full, content: 'changed' }, b64u(publicKey), check)).toBe(false);
        expect(await verifyEnvelopePqSig({ ...full, pq_sig: undefined }, b64u(publicKey), check)).toBe(false);
        expect(await verifyEnvelopePqSig(full, b64u(mldsa87KeyPair().publicKey), check)).toBe(false);
        expect(canonicalDmBytes(full)).toEqual(canonicalDmBytes(env)); // the signatures are not part of the signed bytes
        const noPq = await signDm(env, kp.privateKey, 'did:key:z6Mktest');
        expect(noPq.pq_sig).toBeUndefined();
    });

    it('adds and verifies ML-DSA-87 signatures on room keyrings', async () => {
        const { signRoomKeys, signRoomKeysPq, verifyRoomKeys, ROOM_KEYS_PQ_CONTEXT } = await import('./dmsig.js');
        const { mldsa87KeyPair, mldsa87Sign } = await import('./pq-sign.js');
        const { ed25519PubToDid } = await import('./callsec.js');
        const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify']);
        const did = ed25519PubToDid(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)));
        const { publicKey, secretKey } = mldsa87KeyPair();
        const b64u = bytes => Buffer.from(bytes).toString('base64url');
        const rec = { v: 1, room: 'r1', owner: did, epoch: 0, history: 'from_join', wraps: {} };
        const proof = await signRoomKeys(rec, kp.privateKey, did);
        const pq_sig = await signRoomKeysPq(rec, bytes => b64u(mldsa87Sign(secretKey, bytes, ROOM_KEYS_PQ_CONTEXT)));
        const signed = { ...rec, proof, pq_pub: b64u(publicKey), pq_sig };
        expect(await verifyRoomKeys(signed, { requirePq: true })).toBe(did);
        expect(await verifyRoomKeys({ ...signed, pq_sig: (pq_sig[0] === 'A' ? 'B' : 'A') + pq_sig.slice(1) })).toBeNull();
        expect(await verifyRoomKeys({ ...signed, epoch: 1 })).toBeNull();
    });
});
