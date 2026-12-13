import { describe, it, expect } from 'vitest';
import {
    newVault, addPassphraseSlot, addPrfSlot, removeSlot, unlockWithPassphrase, unlockWithPrf, isVault,
    importDataKey, sealRecord, openRecord, isSealedRecord, enrollDeviceUnlock, evaluateDeviceUnlock, prfSaltFor, b64u,
} from './applock-vault.js';

const FAST = { m: 8 * 1024, t: 1, p: 1 };

describe('app lock vault', () => {
    it('opens with the right passphrase only, through real Argon2id', async () => {
        const { vault, dataKey } = newVault();
        const locked = await addPassphraseSlot(vault, dataKey, 'correct horse', { params: FAST });
        expect(isVault(locked)).toBe(true);
        expect(JSON.stringify(locked)).not.toContain(b64u(dataKey));
        expect(await unlockWithPassphrase(locked, 'correct horse')).toEqual(dataKey);
        expect(await unlockWithPassphrase(locked, 'correct horsf')).toBeNull();
        expect(await unlockWithPassphrase(locked, '')).toBeNull();
        // Tampered KDF settings are refused rather than run (a seized copy cannot be made cheap or huge).
        const weak = { ...locked, slots: locked.slots.map(s => ({ ...s, m: 1024 })) };
        expect(await unlockWithPassphrase(weak, 'correct horse')).toBeNull();
    }, 30000);

    it('opens with the device unlock for its own credential, and slots are bound to the vault', async () => {
        const { vault, dataKey } = newVault();
        const prf = crypto.getRandomValues(new Uint8Array(32)), salt = await prfSaltFor(vault.id);
        const locked = await addPrfSlot(vault, dataKey, { credentialId: 'cred-a', salt, prfOutput: prf });
        expect(await unlockWithPrf(locked, 'cred-a', prf)).toEqual(dataKey);
        expect(await unlockWithPrf(locked, 'cred-b', prf)).toBeNull();
        expect(await unlockWithPrf(locked, 'cred-a', crypto.getRandomValues(new Uint8Array(32)))).toBeNull();
        // The same slot moved into another vault does not open.
        const other = newVault().vault;
        expect(await unlockWithPrf({ ...other, slots: locked.slots }, 'cred-a', prf)).toBeNull();
    });

    it('keeps at least one unlock method and replaces the passphrase in place', async () => {
        const { vault, dataKey } = newVault();
        const kdf = async (pw, salt) => new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array([...pw, ...salt])));
        let v = await addPassphraseSlot(vault, dataKey, 'one', { params: FAST, kdf });
        v = await addPrfSlot(v, dataKey, { credentialId: 'c', salt: await prfSaltFor(v.id), prfOutput: new Uint8Array(32).fill(7) });
        v = await addPassphraseSlot(v, dataKey, 'two', { params: FAST, kdf });
        expect(v.slots.map(s => s.kind).sort()).toEqual(['passphrase', 'prf']);
        expect(await unlockWithPassphrase(v, 'one', { kdf })).toBeNull();
        expect(await unlockWithPassphrase(v, 'two', { kdf })).toEqual(dataKey);
        const onlyPrf = removeSlot(v, v.slots.find(s => s.kind === 'passphrase').id);
        expect(() => removeSlot(onlyPrf, onlyPrf.slots[0].id)).toThrow();
    });

    it('seals stored records bound to their purpose and id', async () => {
        const key = await importDataKey(crypto.getRandomValues(new Uint8Array(32)));
        const sealed = await sealRecord(key, { content: 'meet at the north gate' }, 'dm', 'm1');
        expect(isSealedRecord(sealed)).toBe(true);
        expect(sealed).not.toContain('north');
        expect(await openRecord(key, sealed, 'dm', 'm1')).toEqual({ content: 'meet at the north gate' });
        expect(await openRecord(key, sealed, 'dm', 'm2')).toBeUndefined();
        expect(await openRecord(key, sealed, 'room', 'm1')).toBeUndefined();
        expect(await openRecord(await importDataKey(new Uint8Array(32)), sealed, 'dm', 'm1')).toBeUndefined();
    });

    it('asks the platform authenticator for PRF with user verification', async () => {
        const calls = [], first = new Uint8Array(32).fill(3);
        const credentials = {
            create: async (o) => { calls.push(['create', o.publicKey]); return { rawId: new Uint8Array([1, 2, 3]).buffer, getClientExtensionResults: () => ({ prf: { enabled: true } }) }; },
            get: async (o) => { calls.push(['get', o.publicKey]); return { getClientExtensionResults: () => ({ prf: { results: { first: first.buffer } } }) }; },
        };
        const out = await enrollDeviceUnlock({ vaultId: 'v1', credentials });
        expect(out.credentialId).toBe(b64u(new Uint8Array([1, 2, 3])));
        expect(out.prfOutput).toEqual(first);
        const [create, get] = calls;
        expect(create[1].authenticatorSelection).toMatchObject({ authenticatorAttachment: 'platform', userVerification: 'required' });
        expect(get[1].userVerification).toBe('required');
        expect(new Uint8Array(get[1].extensions.prf.eval.first)).toEqual(await prfSaltFor('v1'));
        expect(await evaluateDeviceUnlock({ vaultId: 'v1', credentialId: out.credentialId,
            credentials: { get: async () => ({ getClientExtensionResults: () => ({}) }) } })).toBeNull();
        // No PRF support: enrollment reports it instead of creating a useless slot.
        expect(await enrollDeviceUnlock({ vaultId: 'v1', credentials: { create: async () => ({ rawId: new Uint8Array(1).buffer, getClientExtensionResults: () => ({}) }) } })).toBeNull();
    });
});
