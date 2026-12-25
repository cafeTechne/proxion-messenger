import { describe, it, expect } from 'vitest';
import {
    newVault, addPassphraseSlot, addPrfSlot, removeSlot, unlockWithPassphrase, unlockWithPrf, isVault,
    addBothSlot, unlockWithBoth, requiresBoth, toBothSlots, toEitherSlots, deriveGatewayKek,
    importDataKey, createRecordSealer, sealRecord, openRecord, isSealedRecord, enrollDeviceUnlock, evaluateDeviceUnlock, prfSaltFor, b64u,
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

describe('require both (passphrase and device unlock)', () => {
    const kdf = async (pw, salt) => new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array([...pw, ...salt])));
    const opts = { params: FAST, kdf };
    const prfA = new Uint8Array(32).fill(5), prfB = new Uint8Array(32).fill(6);

    it('opens only with the passphrase and the PRF output together, through real Argon2id', async () => {
        const { vault, dataKey } = newVault();
        const v = await addBothSlot(vault, dataKey, { passphrase: 'north gate extra', credentialId: 'cred-a', prfOutput: prfA }, { params: FAST });
        expect(v.slots.map(s => s.kind)).toEqual(['both']);
        expect(requiresBoth(v)).toBe(true);
        expect(JSON.stringify(v)).not.toContain(b64u(dataKey));
        expect(await unlockWithBoth(v, 'cred-a', 'north gate extra', prfA)).toEqual(dataKey);
        // Either factor alone, or a wrong one, does not open it.
        expect(await unlockWithPassphrase(v, 'north gate extra')).toBeNull();
        expect(await unlockWithPrf(v, 'cred-a', prfA)).toBeNull();
        expect(await unlockWithBoth(v, 'cred-a', 'north gate extrb', prfA)).toBeNull();
        expect(await unlockWithBoth(v, 'cred-a', 'north gate extra', prfB)).toBeNull();
        expect(await unlockWithBoth(v, 'cred-b', 'north gate extra', prfA)).toBeNull();
        expect(await unlockWithBoth(v, 'cred-a', '', prfA)).toBeNull();
        expect(await unlockWithBoth(v, 'cred-a', 'north gate extra', new Uint8Array(16))).toBeNull();
    }, 30000);

    it('binds the slot to its kind, id and vault, and refuses tampered KDF settings', async () => {
        const { vault, dataKey } = newVault();
        const v = await addBothSlot(vault, dataKey, { passphrase: 'pw', credentialId: 'c', prfOutput: prfA }, opts);
        const slot = v.slots[0];
        const swap = changes => ({ ...v, slots: [{ ...slot, ...changes }] });
        expect(await unlockWithBoth(v, 'c', 'pw', prfA, { kdf })).toEqual(dataKey);
        expect(await unlockWithBoth(swap({ id: 'other-id' }), 'c', 'pw', prfA, { kdf })).toBeNull();
        expect(await unlockWithBoth(swap({ m: 1024 }), 'c', 'pw', prfA, { kdf })).toBeNull();
        // Relabelled as a passphrase or prf slot, the ciphertext does not open with one factor.
        expect(await unlockWithPassphrase(swap({ kind: 'passphrase' }), 'pw', { kdf })).toBeNull();
        expect(await unlockWithPrf(swap({ kind: 'prf', salt: b64u(await prfSaltFor(v.id)) }), 'c', prfA)).toBeNull();
        expect(await unlockWithBoth({ ...newVault().vault, slots: v.slots }, 'c', 'pw', prfA, { kdf })).toBeNull();
    });

    it('switching modes keeps the data key, and no single factor survives the switch', async () => {
        const { vault, dataKey } = newVault();
        const salt = await prfSaltFor(vault.id);
        let v = await addPassphraseSlot(vault, dataKey, 'pw-one', opts);
        v = await addPrfSlot(v, dataKey, { credentialId: 'a', salt, prfOutput: prfA });
        v = await addPrfSlot(v, dataKey, { credentialId: 'b', salt, prfOutput: prfB });
        const kek = await deriveGatewayKek(dataKey);

        const both = await toBothSlots(v, dataKey, 'pw-one', [{ credentialId: 'a', prfOutput: prfA }, { credentialId: 'b', prfOutput: prfB }], opts);
        expect(both.id).toBe(v.id);
        expect(both.slots.map(s => s.kind)).toEqual(['both', 'both']);
        expect(await unlockWithPassphrase(both, 'pw-one', { kdf })).toBeNull();
        expect(await unlockWithPrf(both, 'a', prfA)).toBeNull();
        const opened = await unlockWithBoth(both, 'b', 'pw-one', prfB, { kdf });
        expect(opened).toEqual(dataKey);
        expect(await deriveGatewayKek(opened)).toEqual(kek);

        const either = await toEitherSlots(both, dataKey, 'pw-one', [{ credentialId: 'a', prfOutput: prfA }], opts);
        expect(requiresBoth(either)).toBe(false);
        expect(either.slots.map(s => s.kind)).toEqual(['passphrase', 'prf']);
        expect(await unlockWithPassphrase(either, 'pw-one', { kdf })).toEqual(dataKey);
        expect(await unlockWithPrf(either, 'a', prfA)).toEqual(dataKey);
        expect(await unlockWithBoth(either, 'a', 'pw-one', prfA, { kdf })).toBeNull();
    });

    it('never leaves a vault without a slot that opens', async () => {
        const { vault, dataKey } = newVault();
        await expect(toBothSlots(vault, dataKey, 'pw', [], opts)).rejects.toThrow();
        await expect(toEitherSlots(vault, dataKey, 'pw', [], opts)).rejects.toThrow();
        await expect(addBothSlot(vault, dataKey, { passphrase: 'pw', credentialId: 'c', prfOutput: new Uint8Array(8) }, opts)).rejects.toThrow();
        let v = await addBothSlot(vault, dataKey, { passphrase: 'pw', credentialId: 'a', prfOutput: prfA }, opts);
        v = await addBothSlot(v, dataKey, { passphrase: 'pw', credentialId: 'b', prfOutput: prfB }, opts);
        const one = removeSlot(v, v.slots[0].id);
        expect(() => removeSlot(one, one.slots[0].id)).toThrow();
        // Re-adding the same credential replaces its slot rather than stacking.
        expect((await addBothSlot(v, dataKey, { passphrase: 'pw', credentialId: 'a', prfOutput: prfA }, opts)).slots).toHaveLength(2);
    });
});

describe('record sealer', () => {
    it('seals values and bytes bound to purpose and id, and tags deterministically per key', async () => {
        const raw = crypto.getRandomValues(new Uint8Array(32)), sealer = await createRecordSealer(raw);
        const sealed = await sealer.seal({ text: 'meet at dawn' }, 'dmhistory', 'm1');
        expect(sealed).not.toContain('dawn');
        expect(await sealer.open(sealed, 'dmhistory', 'm1')).toEqual({ text: 'meet at dawn' });
        expect(await sealer.open(sealed, 'dmhistory', 'm2')).toBeUndefined();
        expect(await sealer.open(sealed, 'dmhistory-state', 'm1')).toBeUndefined();
        const bytes = new TextEncoder().encode('file bytes');
        const box = await sealer.sealBytes(bytes, 'dmhistory-file', 'm1');
        expect(box.length).toBe(bytes.length + 28);
        expect(await sealer.openBytes(box, 'dmhistory-file', 'm1')).toEqual(bytes);
        expect(await sealer.openBytes(box, 'dmhistory-file', 'm2')).toBeNull();
        box[box.length - 1] ^= 1;
        expect(await sealer.openBytes(box, 'dmhistory-file', 'm1')).toBeNull();
        const tag = await sealer.tag('thread-1');
        expect(tag).toMatch(/^[A-Za-z0-9_-]{64}$/);
        expect(await sealer.tag('thread-1')).toBe(tag);
        expect(await (await createRecordSealer(raw)).tag('thread-1')).toBe(tag);
        expect(await (await createRecordSealer(new Uint8Array(32))).tag('thread-1')).not.toBe(tag);
    });

    it('does not use the data key directly as the record key', async () => {
        const raw = crypto.getRandomValues(new Uint8Array(32));
        const sealed = await (await createRecordSealer(raw)).seal('x', 'p', 'i');
        expect(await openRecord(await importDataKey(raw), sealed, 'p', 'i')).toBeUndefined();
    });
});
