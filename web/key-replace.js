// "Replace my keys" (docs/KEY_BACKUP.md, "Replacing keys"): new Ed25519,
// X25519, X-Wing and ML-DSA-87 keys for this browser, made and stored like a
// first-run identity (seed-held, sealed by App Lock), published with an epoch
// above both the published and the local one. A device that still holds the
// old keys, for example one that restored a stolen backup, then sees a higher
// epoch for another key and stops publishing. Ratchet sessions are dropped.
//
// Asked from Settings > Key backup and from the "restored on another device"
// notice, always behind one confirmation. After the page reloads with the new
// keys, it offers to delete the old pod copy (if there is one) and to make a
// new key backup. Nothing else is suggested, then or later.
//
// Host pieces are injected: `newKeys()` (e2e.js newAccountKeys), `readPublished()`
// (x25519-pub.json or null; throws when the pod cannot be read), `localEpoch()`,
// `replace(keys, { epoch })` (stores them; see applyRestore), `reload()`,
// `session` (sessionStorage: one flag across the reload, no account data),
// `hasPodCopy()`, `removePodCopy()`, `openBackup()`, `showSettings()` and the
// confirm dialog.

import { t } from './i18n.js';

const FLAG = 'proxion_keys_replaced';
const ID = { open: 'key-replace-btn', notice: 'key-clone-replace', status: 'key-backup-status', retry: 'key-backup-retry-btn' };
const epochOf = (v) => (Number.isSafeInteger(v) && v >= 0 && v <= 2 ** 31 ? v : null);

/** The epoch new keys are published with: one above the published and the local epoch. */
export function replaceEpoch(published, local) {
    return Math.max(epochOf(published?.epoch) ?? 0, epochOf(local) ?? 0) + 1;
}

export function createKeyReplace({ doc = globalThis.document, newKeys, readPublished, localEpoch, replace, reload = () => {},
    session = globalThis.sessionStorage, hasPodCopy = async () => false, removePodCopy = async () => null, openBackup = () => {},
    showConfirm, enabled = () => true, showSettings = () => {} }) {
    const $ = (id) => doc?.getElementById?.(id) || null;
    const confirmAsync = (message, opts) => new Promise((resolve) => {
        if (!showConfirm) { resolve(true); return; }
        showConfirm(message, () => resolve(true), () => resolve(false), opts);
    });
    const setStatus = (key, { error = false } = {}) => {
        const el = $(ID.status);
        if (el) {
            el.textContent = key ? t(key) : '';
            el.setAttribute?.('role', error ? 'alert' : 'status');
            if (error) el.removeAttribute?.('aria-live');
            else el.setAttribute?.('aria-live', 'polite');
            el.classList?.toggle('field-error', !!error);
        }
        const retryBtn = $(ID.retry);
        if (retryBtn) retryBtn.hidden = true;
    };
    let busy = false;

    /** Asks once, then makes, stores and (after the reload) publishes new keys. Resolves true when replaced. */
    async function start() {
        if (!enabled() || busy) return false;
        busy = true;
        const btn = $(ID.open); if (btn) btn.disabled = true;
        try {
            const yes = await confirmAsync(t('keyReplace.confirmBody'), { title: t('keyReplace.confirmTitle'),
                confirmLabel: t('keyReplace.verb'), checkLabel: t('keyReplace.confirmCheck'), danger: true });
            if (!yes) return false;
            setStatus('keyReplace.working');
            let published;
            // Without the published epoch the new one could be too low to win.
            try { published = await readPublished(); } catch { setStatus('keyReplace.failed', { error: true }); return false; }
            const epoch = replaceEpoch(published, localEpoch());
            try { await replace(newKeys(), { epoch }); } catch (err) {
                console.warn('[Proxion] key replace failed:', err);
                setStatus('keyReplace.failed', { error: true });
                return false;
            }
            try { session?.setItem(FLAG, '1'); } catch { /* the offers are skipped */ }
            setStatus('keyReplace.reloading');
            reload();
            return true;
        } finally { busy = false; if (btn) btn.disabled = false; }
    }

    /** After the reload: offer to delete the old pod copy, then to back up the new keys. */
    async function resume() {
        let flagged = false;
        try { flagged = session?.getItem(FLAG) === '1'; session?.removeItem(FLAG); } catch { flagged = false; }
        if (!flagged || !enabled()) return false;
        if (await hasPodCopy().catch(() => false)) {
            const remove = await confirmAsync(t('keyReplace.deleteOldBody'), { title: t('keyReplace.deleteOldTitle'),
                confirmLabel: t('keyBackup.deleteVerb'), cancelLabel: t('keyReplace.keep'), danger: true });
            if (remove) await removePodCopy().catch(() => null);
        }
        const backup = await confirmAsync(t('keyReplace.backupBody'), { title: t('keyReplace.backupTitle'),
            confirmLabel: t('keyBackup.create'), cancelLabel: t('keyReplace.notNow') });
        if (backup) openBackup();
        return true;
    }

    function wire() {
        if (!doc) return;
        $(ID.open)?.addEventListener('click', () => { start(); });
        // From the notice, Settings > Key backup opens first, so progress shows there.
        $(ID.notice)?.addEventListener('click', () => { showSettings(); start(); });
    }

    return { wire, start, resume, isBusy: () => busy };
}
