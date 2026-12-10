import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { ml_kem768 } from './pq.bundle.js';
import { XWING, xwingKeyPair, xwingEncapsulate, xwingDecapsulate } from './pq-kem.js';

const vectors = JSON.parse(readFileSync(new URL('./test-vectors/pq-kem.json', import.meta.url), 'utf8'));
const hex = value => Uint8Array.from(value.match(/../g).map(byte => parseInt(byte, 16)));
const toHex = value => Buffer.from(value).toString('hex');
const sha256 = value => createHash('sha256').update(value).digest('hex');

describe('ML-KEM-768 against NIST ACVP vectors (FIPS 203)', () => {
    it('derives the published keys from d and z', () => {
        expect(vectors.ml_kem768_keygen.length).toBeGreaterThan(0);
        for (const t of vectors.ml_kem768_keygen) {
            const { publicKey, secretKey } = ml_kem768.keygen(new Uint8Array([...hex(t.d), ...hex(t.z)]));
            expect(toHex(publicKey)).toBe(t.ek);
            expect(sha256(secretKey)).toBe(t.dk_sha256);
        }
    });
    it('encapsulates to the published ciphertext and key', () => {
        for (const t of vectors.ml_kem768_encapsulation) {
            const { cipherText, sharedSecret } = ml_kem768.encapsulate(hex(t.ek), hex(t.m));
            expect(toHex(cipherText)).toBe(t.c);
            expect(toHex(sharedSecret)).toBe(t.k);
        }
    });
    it('decapsulates valid and modified ciphertexts to the published keys (implicit rejection)', () => {
        expect(vectors.ml_kem768_decapsulation.some(t => !t.testPassed)).toBe(true);
        for (const t of vectors.ml_kem768_decapsulation) {
            expect(toHex(ml_kem768.decapsulate(hex(t.c), hex(t.dk)))).toBe(t.k);
        }
    });
});

describe('X-Wing against the IETF draft vectors', () => {
    it('reproduces key generation, encapsulation and decapsulation exactly', () => {
        expect(vectors.xwing.length).toBe(3);
        for (const t of vectors.xwing) {
            const keys = xwingKeyPair(hex(t.seed));
            expect(toHex(keys.publicKey)).toBe(t.pk);
            const { cipherText, sharedSecret } = xwingEncapsulate(keys.publicKey, hex(t.eseed));
            expect(toHex(cipherText)).toBe(t.ct);
            expect(toHex(sharedSecret)).toBe(t.ss);
            expect(toHex(xwingDecapsulate(hex(t.ct), keys.secretKey))).toBe(t.ss);
        }
    });
});

describe('X-Wing wrapper', () => {
    it('agrees on a random shared secret and gives an unrelated one for a tampered ciphertext', () => {
        const keys = xwingKeyPair();
        expect(keys.publicKey.length).toBe(XWING.publicKey);
        const { cipherText, sharedSecret } = xwingEncapsulate(keys.publicKey);
        expect(cipherText.length).toBe(XWING.cipherText);
        expect(xwingDecapsulate(cipherText, keys.secretKey)).toEqual(sharedSecret);
        for (const index of [0, 1087, 1088, 1119]) { // ML-KEM part and X25519 part
            const tampered = cipherText.slice(); tampered[index] ^= 1;
            expect(xwingDecapsulate(tampered, keys.secretKey)).not.toEqual(sharedSecret);
        }
        expect(xwingDecapsulate(cipherText, xwingKeyPair().secretKey)).not.toEqual(sharedSecret);
    });
    it('rejects wrong lengths and types', () => {
        const keys = xwingKeyPair();
        expect(() => xwingKeyPair(new Uint8Array(31))).toThrow('seed');
        expect(() => xwingEncapsulate(keys.publicKey.slice(1))).toThrow('public key');
        expect(() => xwingEncapsulate(Array.from(keys.publicKey))).toThrow('public key');
        expect(() => xwingEncapsulate(keys.publicKey, new Uint8Array(32))).toThrow('encapsulation seed');
        expect(() => xwingDecapsulate(new Uint8Array(1119), keys.secretKey)).toThrow('ciphertext');
        expect(() => xwingDecapsulate(new Uint8Array(1120), new Uint8Array(64))).toThrow('secret key');
    });
});
