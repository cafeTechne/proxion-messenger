// storage-persist.js: ask the browser to keep this origin's data, and report
// whether it agreed. Without persistence, a browser can clear IndexedDB and
// localStorage under disk pressure (and Safari after a week unused), which
// loses the key store. Asking never shows a prompt in most browsers and never
// blocks the caller.

import { isIosSafariTab } from './install-prompt.js';

// Ask once, uncached: true persisted, false may be cleared, null unsupported or failed.
export async function askPersistence(storage = globalThis.navigator?.storage) {
    if (!storage || typeof storage.persist !== 'function') return null;
    try {
        if (typeof storage.persisted === 'function' && await storage.persisted()) return true;
        return (await storage.persist()) === true;
    } catch { return null; }
}

let asked = null;
// Once per page load; later calls share the first answer.
export function requestPersistentStorage({ storage = globalThis.navigator?.storage, reset = false } = {}) {
    if (reset) asked = null;
    if (!asked) asked = askPersistence(storage);
    return asked;
}

// Current state without asking: 'persisted' | 'prompt' (not granted) | 'unsupported'.
export async function persistenceState({ storage = globalThis.navigator?.storage } = {}) {
    if (!storage || typeof storage.persisted !== 'function') return 'unsupported';
    try { return (await storage.persisted()) === true ? 'persisted' : 'prompt'; } catch { return 'unsupported'; }
}

// Pure: which status text the Settings row shows.
// -> { status: 'kept' | 'mayClear' | null, showBackup: bool, iosInstall: bool }
export function storageRowModel(state, { iosTab = false } = {}) {
    if (state === 'persisted') return { status: 'kept', showBackup: false, iosInstall: false };
    if (state === 'prompt') return { status: 'mayClear', showBackup: true, iosInstall: !!iosTab };
    return { status: null, showBackup: false, iosInstall: false };
}

export async function renderStorageRow(doc, t, { storage, win, nav } = {}) {
    const row = doc.getElementById('settings-storage-row');
    if (!row) return;
    const state = await persistenceState({ storage });
    const m = storageRowModel(state, { iosTab: isIosSafariTab(win, nav) });
    row.hidden = !m.status;
    const status = doc.getElementById('settings-storage-status');
    if (status && m.status) status.textContent = t(m.status === 'kept' ? 'settings.storage.persisted' : 'settings.storage.mayClear');
    const detail = doc.getElementById('settings-storage-detail');
    if (detail) {
        detail.hidden = !m.showBackup;
        if (m.showBackup) detail.textContent = t(m.iosInstall ? 'settings.storage.iosHint' : 'settings.storage.mayClearHint');
    }
    const link = doc.getElementById('settings-storage-backup-link');
    if (link) link.hidden = !m.showBackup;
}
