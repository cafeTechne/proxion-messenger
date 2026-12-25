import { describe, it, expect, vi } from 'vitest';
import { askPersistence, requestPersistentStorage, persistenceState, storageRowModel, renderStorageRow } from './storage-persist.js';

describe('askPersistence', () => {
    it('returns true without asking when already persisted', async () => {
        const persist = vi.fn();
        expect(await askPersistence({ persisted: async () => true, persist })).toBe(true);
        expect(persist).not.toHaveBeenCalled();
    });
    it('asks when not persisted and reports the answer', async () => {
        expect(await askPersistence({ persisted: async () => false, persist: async () => true })).toBe(true);
        expect(await askPersistence({ persisted: async () => false, persist: async () => false })).toBe(false);
    });
    it('null when unsupported or failing', async () => {
        expect(await askPersistence({})).toBeNull();
        expect(await askPersistence(null)).toBeNull();
        expect(await askPersistence({ persist: async () => { throw new Error('x'); } })).toBeNull();
    });
});

describe('requestPersistentStorage', () => {
    it('asks once per page load', async () => {
        const persist = vi.fn(async () => true);
        const storage = { persisted: async () => false, persist };
        expect(await requestPersistentStorage({ storage, reset: true })).toBe(true);
        expect(await requestPersistentStorage({ storage })).toBe(true);
        expect(persist).toHaveBeenCalledTimes(1);
    });
});

describe('persistenceState', () => {
    it('maps to persisted, prompt, unsupported', async () => {
        expect(await persistenceState({ storage: { persisted: async () => true } })).toBe('persisted');
        expect(await persistenceState({ storage: { persisted: async () => false } })).toBe('prompt');
        expect(await persistenceState({ storage: {} })).toBe('unsupported');
        expect(await persistenceState({ storage: null })).toBe('unsupported');
        expect(await persistenceState({ storage: { persisted: async () => { throw new Error('x'); } } })).toBe('unsupported');
    });
});

describe('storageRowModel', () => {
    it('kept', () => expect(storageRowModel('persisted')).toEqual({ status: 'kept', showBackup: false, iosInstall: false }));
    it('may clear points at backup, and at installing on an iOS tab', () => {
        expect(storageRowModel('prompt')).toEqual({ status: 'mayClear', showBackup: true, iosInstall: false });
        expect(storageRowModel('prompt', { iosTab: true }).iosInstall).toBe(true);
    });
    it('hides when unsupported', () => expect(storageRowModel('unsupported').status).toBeNull());
});

describe('renderStorageRow', () => {
    const mk = () => {
        const els = Object.fromEntries(['settings-storage-row', 'settings-storage-status', 'settings-storage-detail', 'settings-storage-backup-link'].map((k) => [k, { hidden: true, textContent: '' }]));
        return { els, getElementById: (id) => els[id] };
    };
    const t = (k) => k;
    const win = { matchMedia: () => ({ matches: false }) };
    it('persisted shows only the status', async () => {
        const d = mk();
        await renderStorageRow(d, t, { storage: { persisted: async () => true }, win, nav: {} });
        expect(d.els['settings-storage-row'].hidden).toBe(false);
        expect(d.els['settings-storage-status'].textContent).toBe('settings.storage.persisted');
        expect(d.els['settings-storage-backup-link'].hidden).toBe(true);
    });
    it('not persisted on iOS Safari tab mentions installing', async () => {
        const d = mk();
        const nav = { userAgent: 'iPhone', standalone: false };
        await renderStorageRow(d, t, { storage: { persisted: async () => false }, win, nav });
        expect(d.els['settings-storage-status'].textContent).toBe('settings.storage.mayClear');
        expect(d.els['settings-storage-detail'].textContent).toBe('settings.storage.iosHint');
        expect(d.els['settings-storage-backup-link'].hidden).toBe(false);
    });
    it('unsupported hides the row', async () => {
        const d = mk();
        await renderStorageRow(d, t, { storage: {}, win, nav: {} });
        expect(d.els['settings-storage-row'].hidden).toBe(true);
    });
});
