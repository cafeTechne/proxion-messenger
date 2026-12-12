import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { MLDSA65, mldsaKeyPair, mldsaSign, mldsaVerify } from './pq-sign.js';

const vectors = JSON.parse(readFileSync(new URL('./test-vectors/pq-dsa.json', import.meta.url), 'utf8'));
const hex = value => Uint8Array.from((value.match(/../g) || []).map(byte => parseInt(byte, 16)));
const toHex = value => Buffer.from(value).toString('hex');

describe('ML-DSA-65 against NIST ACVP vectors (FIPS 204)', () => {
    it('derives the published keys from the seed', () => {
        for (const t of vectors.ml_dsa65_keygen) {
            const { publicKey, secretKey } = mldsaKeyPair(hex(t.seed));
            expect(toHex(publicKey)).toBe(t.pk);
            expect(createHash('sha256').update(secretKey).digest('hex')).toBe(t.sk_sha256);
        }
    });
    it('accepts exactly the valid signatures (pure, with context)', () => {
        expect(vectors.ml_dsa65_sigver.filter(t => !t.testPassed).length).toBeGreaterThan(0);
        for (const t of vectors.ml_dsa65_sigver) {
            expect(mldsaVerify(hex(t.pk), hex(t.message), hex(t.signature), hex(t.context)), `tcId ${t.tcId}: ${t.reason}`).toBe(t.testPassed);
        }
    });
});

describe('ML-DSA wrapper', () => {
    it('signs, verifies, and binds the context', () => {
        const { publicKey, secretKey } = mldsaKeyPair();
        const message = new TextEncoder().encode('canonical envelope bytes');
        const sig = mldsaSign(secretKey, message, 'proxion-dm-envelope-v1');
        expect(sig.length).toBe(MLDSA65.signature);
        expect(mldsaSign(secretKey, message, 'proxion-dm-envelope-v1')).toEqual(sig); // exact retries resend identical bytes
        expect(mldsaVerify(publicKey, message, sig, 'proxion-dm-envelope-v1')).toBe(true);
        expect(mldsaVerify(publicKey, message, sig, 'proxion-other-v1')).toBe(false);
        const altered = message.slice(); altered[0] ^= 1;
        expect(mldsaVerify(publicKey, altered, sig, 'proxion-dm-envelope-v1')).toBe(false);
        expect(mldsaVerify(publicKey.slice(1), message, sig, 'proxion-dm-envelope-v1')).toBe(false);
        expect(mldsaVerify(publicKey, message, sig.slice(1), 'proxion-dm-envelope-v1')).toBe(false);
        expect(() => mldsaKeyPair(new Uint8Array(31))).toThrow();
    });
});
