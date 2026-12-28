// Restoring a browser key backup (docs/KEY_BACKUP.md, "Restore rules").
//
// Offered at sign-in when this browser has no keys for the account and the pod
// holds a key backup or the account already publishes keys (new ones here would
// replace those), and in Settings > Key backup (pod copy or a file). The
// backup is opened with the code or passphrase its header names, must belong to
// the signed-in WebID, and its seeds must give the public keys it lists. If the
// account now publishes other keys, the backup is older: the user is told and
// chooses. Restoring over keys this browser already has always asks first.
//
// Host pieces are injected: `argon2`, `loadPodCopy()` (createKeyBackupPod's
// load), `readPublished()` (the account's x25519-pub.json, or null), `webId()`,
// `hasLocalKeys()`, `apply(result)` (stores the keys; see applyRestore), the
// confirm dialog, and `onRestored(mode)`.

import { t } from './i18n.js';
import { closeDialog } from './focus-trap.js';
import {
    parseEnvelope, decryptBackup, accountSection, retiredXwingSeeds, b64u, unb64uStrict, KeyBackupError, KeyBackupAccountMismatchError,
} from './key-backup.js';
import { ed25519FromSeed, x25519FromSeed } from './seed-keys.js';
import { kemKeyPair, loadSigner } from './pq-wasm.js';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const ID = {
    open: 'key-restore-btn', modal: 'key-restore-modal', close: 'key-restore-close-btn', intro: 'key-restore-intro', choose: 'key-restore-choose-step',
    fromPod: 'key-restore-pod-btn', fromFile: 'key-restore-file-btn', file: 'key-restore-file-input',
    secretStep: 'key-restore-secret-step', explain: 'key-restore-secret-explain', label: 'key-restore-secret-label',
    secret: 'key-restore-secret', status: 'key-restore-status', retry: 'key-restore-retry-btn',
    cancel: 'key-restore-cancel-btn', submit: 'key-restore-submit-btn',
};

/**
 * The public keys the seeds of a browser-account section give:
 * { ed25519, x25519, xwing, mldsa87 } (base64url). Throws KeyBackupError for a
 * malformed seed.
 */
export async function derivePublicKeys(keys, { kemPublic = async (seed) => (await kemKeyPair(seed)).publicKey, signer = loadSigner } = {}) {
    const ed = unb64uStrict(keys?.ed25519_seed, 32), x = unb64uStrict(keys?.x25519_priv, 32);
    const xw = unb64uStrict(keys?.xwing_seed, 32), ml = unb64uStrict(keys?.mldsa87_seed, 32);
    try {
        if (!ed || !x || !xw || !ml) throw new KeyBackupError();
        const ed25519 = b64u((await ed25519FromSeed(ed)).pubBytes);
        const x25519 = (await x25519FromSeed(x)).pub;
        // The PQ backends may keep or transfer what they are given: hand them copies.
        const xwing = b64u(await kemPublic(new Uint8Array(xw)));
        const s = await signer(new Uint8Array(ml));
        let mldsa87;
        try { mldsa87 = b64u(s.publicKey); } finally { s.release?.(); }
        return { ed25519, x25519, xwing, mldsa87 };
    } finally { for (const b of [ed, x, xw, ml]) b?.fill(0); }
}

const epochOf = (v) => (Number.isSafeInteger(v) && v >= 0 && v <= 2 ** 31 ? v : null);

/** 'none' (nothing published), 'same' or 'different' keys than the section's. */
export function comparePublished(section, published) {
    if (!published || typeof published.pub !== 'string') return 'none';
    const sameXwing = typeof published.xwing_pub !== 'string' || published.xwing_pub === section.pubs.xwing;
    return published.pub === section.pubs.x25519 && sameXwing ? 'same' : 'different';
}

/** The epoch a restore publishes: one above both the backup's and the published one. */
export function nextEpoch(section, published) {
    return Math.max(epochOf(published?.epoch) ?? 0, section.epoch) + 1;
}

/**
 * Opens a backup for the signed-in account and checks it. Returns
 * { section, published: 'none' | 'same' | 'different', epoch, retiredXwing }. Throws
 * KeyBackupError when it does not open, or when its seeds do not give its
 * public keys; KeyBackupAccountMismatchError when it is another account's.
 */
export async function openForRestore({ envelope, secret, argon2, webId, published = null, derive = derivePublicKeys }) {
    const opened = await decryptBackup({ envelope, secret, argon2, expectWebId: webId });
    const section = accountSection(opened);
    const pubs = await derive(section.keys);
    if (['ed25519', 'x25519', 'xwing', 'mldsa87'].some((k) => pubs[k] !== section.pubs[k])) throw new KeyBackupError();
    return { section, published: comparePublished(section, published), epoch: nextEpoch(section, published), retiredXwing: retiredXwingSeeds(opened) };
}

/**
 * Stores a restore: the Ed25519 seed, then the E2E keys with the new epoch
 * (which drops old sessions), then peers if the backup has them, and forgets a
 * kept backup key, which belonged to the keys being replaced.
 */
export async function applyRestore({ section, epoch, retiredXwing = [] }, { storeIdentity, importKeys, importPeers, forgetKeptKey }) {
    const seed = unb64uStrict(section.keys.ed25519_seed, 32);
    try { await storeIdentity(seed); } finally { seed.fill(0); }
    await importKeys(section.keys, { epoch, retiredXwing });
    const peers = section.peers ? importPeers(section.peers) : 0;
    forgetKeptKey?.();
    return { peers };
}

export function createKeyBackupRestore({ doc = globalThis.document, argon2, loadPodCopy, readPublished = async () => null, webId,
    hasLocalKeys = async () => true, apply, showConfirm, enabled = () => true, onRestored = () => {} }) {
    const $ = (id) => doc?.getElementById?.(id) || null;
    const confirmAsync = (message, opts) => new Promise((resolve) => {
        if (!showConfirm) { resolve(true); return; }
        showConfirm(message, () => resolve(true), () => resolve(false), opts);
    });
    // The open dialog: { mode: 'signin' | 'settings', pod, podError, envelope, kind, busy, resolve }
    let state = null;

    function setStatus(key, { error = false, invalidSecret = false } = {}) {
        const el = $(ID.status);
        if (el) {
            el.textContent = key ? t(key) : '';
            el.setAttribute?.('role', error ? 'alert' : 'status');
            if (error) el.removeAttribute?.('aria-live');
            else el.setAttribute?.('aria-live', 'polite');
            el.classList?.toggle('field-error', !!error);
        }
        const input = $(ID.secret);
        if (input) {
            if (invalidSecret) input.setAttribute?.('aria-invalid', 'true');
            else input.removeAttribute?.('aria-invalid');
        }
    }
    function sync() {
        if (!state) return;
        const secretShown = !!state.envelope;
        const choose = $(ID.choose), secretStep = $(ID.secretStep), submitBtn = $(ID.submit);
        if (choose) choose.hidden = secretShown;
        if (secretStep) secretStep.hidden = !secretShown;
        if (submitBtn) { submitBtn.hidden = !secretShown; submitBtn.disabled = state.busy || !($(ID.secret)?.value || '').trim(); }
        const pod = $(ID.fromPod);
        if (pod) { pod.hidden = !state.pod; pod.disabled = state.busy; }
        const file = $(ID.fromFile); if (file) file.disabled = state.busy;
        const closeBtn = $(ID.close);
        if (closeBtn) { closeBtn.hidden = state.mode === 'signin'; closeBtn.disabled = state.busy; }
        const retryBtn = $(ID.retry);
        if (retryBtn) { retryBtn.hidden = secretShown || !(state.podError || state.replacing); retryBtn.disabled = state.busy; }
        const cancelBtn = $(ID.cancel);
        if (cancelBtn) {
            cancelBtn.disabled = state.busy;
            cancelBtn.textContent = t(secretShown ? 'ui.back' : state.mode === 'signin' ? 'keyRestore.startFresh' : 'btn.cancel');
        }
    }

    function show(mode, pod, { podError = false, replacing = false } = {}) {
        state = { mode, pod, replacing, podError: !!podError, envelope: null, kind: null, busy: false, resolve: null };
        const intro = $(ID.intro);
        if (intro) intro.textContent = t(replacing ? 'keyRestore.introReplace' : mode === 'signin' ? 'keyRestore.introSignIn' : 'keyRestore.introSettings');
        const modal = $(ID.modal);
        // At sign-in the choice is required: Escape must not pick one.
        if (modal) { modal.toggleAttribute('data-modal-persistent', mode === 'signin'); modal.style.display = 'flex'; }
        const input = $(ID.secret);
        if (input) {
            input.value = '';
            if (!input.getAttribute?.('aria-describedby')) input.setAttribute?.('aria-describedby', ID.status);
        }
        if (state.podError) setStatus('keyBackup.podUnavailable', { error: true });
        else setStatus(null);
        sync();
        ($(pod ? ID.fromPod : ID.fromFile))?.focus?.();
        return new Promise((resolve) => { state.resolve = resolve; });
    }

    function close(outcome) {
        if (!state) return;
        const { resolve } = state;
        state = null;
        const input = $(ID.secret); if (input) input.value = '';
        const retryBtn = $(ID.retry); if (retryBtn) retryBtn.hidden = true;
        setStatus(null);
        const modal = $(ID.modal);
        if (modal) { modal.removeAttribute('data-modal-persistent'); closeDialog(modal); }
        resolve?.(outcome);
    }

    function useEnvelope(envelope) {
        let header;
        try { header = parseEnvelope(envelope).header; } catch { setStatus('keyRestore.notBackup', { error: true }); return; }
        state.envelope = envelope;
        state.kind = header.secret;
        const code = header.secret === 'code';
        const explain = $(ID.explain); if (explain) explain.textContent = t(code ? 'keyRestore.codeExplain' : 'keyRestore.passphraseExplain');
        const label = $(ID.label); if (label) label.textContent = t(code ? 'keyRestore.code' : 'keyBackup.passphrase');
        const input = $(ID.secret);
        if (input) {
            input.value = '';
            input.type = code ? 'text' : 'password';
            input.autocapitalize = code ? 'characters' : 'off';
        }
        setStatus(null);
        sync();
        input?.focus?.();
    }

    function fromPod() {
        if (!state || state.busy || !state.pod) return;
        useEnvelope(state.pod.envelope);
    }

    async function fromFile(file) {
        if (!state || state.busy || !file) return;
        if (file.size > MAX_FILE_BYTES) { setStatus('keyRestore.notBackup', { error: true }); return; }
        let text = null;
        try { text = await file.text(); } catch { text = null; }
        if (!state) return;
        if (typeof text !== 'string') { setStatus('keyRestore.notBackup', { error: true }); return; }
        useEnvelope(text);
    }

    async function submit() {
        const s = state;
        if (!s || s.busy || !s.envelope) return;
        const secret = $(ID.secret)?.value || '';
        if (!secret.trim()) return;
        s.busy = true; sync();
        setStatus('keyRestore.opening');
        try {
            let published = null;
            try { published = await readPublished(); } catch { published = null; }
            let result;
            try {
                result = await openForRestore({ envelope: s.envelope, secret, argon2, webId: webId(), published });
            } catch (err) {
                if (state !== s) return;
                if (err instanceof KeyBackupAccountMismatchError) setStatus('keyRestore.otherAccount', { error: true });
                else if (err instanceof KeyBackupError) {
                    setStatus(s.kind === 'code' ? 'keyRestore.wrongCode' : 'keyRestore.wrongPassphrase', { error: true, invalidSecret: true });
                    $(ID.secret)?.focus?.();
                } else { console.warn('[Proxion] key restore failed:', err); setStatus('keyRestore.failed', { error: true }); }
                return;
            }
            if (state !== s) return;
            if (result.published === 'different') {
                setStatus(null);
                const yes = await confirmAsync(t('keyRestore.olderBody'), { title: t('keyRestore.olderTitle'), confirmLabel: t('keyRestore.olderVerb'), danger: true });
                if (!yes || state !== s) return;
            }
            // Never replace this browser's keys without asking.
            if (s.mode !== 'signin' || await hasLocalKeys()) {
                setStatus(null);
                const yes = await confirmAsync(t('keyRestore.replaceBody'), { title: t('keyRestore.replaceTitle'), confirmLabel: t('keyRestore.replaceVerb'), danger: true });
                if (!yes || state !== s) return;
            }
            setStatus('keyRestore.restoring');
            try { await apply(result); } catch (err) {
                console.warn('[Proxion] key restore failed:', err);
                if (state === s) setStatus('keyRestore.failed', { error: true });
                return;
            }
            if (state !== s) return;
            const mode = s.mode;
            if (mode === 'settings') setStatus('keyRestore.reloading');
            else close('restored');
            onRestored(mode, result);
        } finally {
            s.busy = false;
            if (state === s) sync();
        }
    }

    /**
     * At sign-in: offers a restore when this browser has no keys for the
     * account and the pod has a key backup, or the account publishes keys that
     * new ones would replace. Resolves 'restored', 'fresh' (the
     * user chose new keys) or 'skipped' (nothing to offer).
     */
    async function offerAtSignIn() {
        if (!enabled() || state) return 'skipped';
        if (await hasLocalKeys()) return 'skipped';
        const pod = await loadPodCopy().catch(() => null);
        if (pod && !pod.error && typeof pod.envelope === 'string') return show('signin', pod);
        const published = await readPublished().catch(() => null);
        if (!published || state) return 'skipped';
        return show('signin', null, { podError: !!pod?.error, replacing: true });
    }

    async function readPodForSettings() {
        try {
            const pod = await loadPodCopy();
            if (!pod) return { pod: null, podError: false };
            if (pod.error || typeof pod.envelope !== 'string') return { pod: null, podError: true };
            return { pod, podError: false };
        } catch {
            return { pod: null, podError: true };
        }
    }

    /** Settings: restore from the pod copy (if there is one) or a file. */
    let loadingSettings = false;
    async function openFromSettings() {
        if (!enabled() || state || loadingSettings) return null;
        loadingSettings = true;
        const openBtn = $(ID.open); if (openBtn) openBtn.disabled = true;
        let res;
        try { res = await readPodForSettings(); }
        finally { loadingSettings = false; if (openBtn) openBtn.disabled = false; }
        if (state) return null;
        return show('settings', res.pod, { podError: res.podError });
    }

    async function retryPodLoad() {
        const s = state;
        if (!s || s.busy || s.envelope || (s.mode !== 'settings' && !s.replacing)) return;
        s.busy = true;
        sync();
        setStatus('keyBackup.checking');
        let res;
        try { res = await readPodForSettings(); }
        finally {
            s.busy = false;
            if (state === s) {
                s.pod = res?.pod || null;
                s.podError = !res || res.podError;
                sync();
            }
        }
        if (state !== s) return;
        if (s.pod) {
            setStatus(null);
            $(ID.fromPod)?.focus?.();
        } else if (s.podError) {
            setStatus('keyBackup.podUnavailable', { error: true });
            $(ID.retry)?.focus?.();
        } else {
            setStatus('keyBackup.noPodCopy');
            $(ID.fromFile)?.focus?.();
        }
    }

    async function cancel() {
        const s = state;
        if (!s || s.busy) return;
        if (s.envelope) {
            // Back to the choice of source.
            s.envelope = null; s.kind = null;
            const input = $(ID.secret); if (input) input.value = '';
            if (s.podError) setStatus('keyBackup.podUnavailable', { error: true });
            else setStatus(null);
            sync();
            ($(s.pod ? ID.fromPod : ID.fromFile))?.focus?.();
            return;
        }
        if (s.mode === 'signin' && (s.pod || s.replacing)) {
            s.busy = true; sync();
            try {
                const yes = await confirmAsync(t(s.replacing ? 'keyRestore.replaceAccountBody' : 'keyRestore.startFreshBody'), {
                    title: t('keyRestore.startFreshTitle'),
                    confirmLabel: t('keyRestore.startFreshVerb'),
                    danger: true,
                });
                if (!yes || state !== s) return;
            } finally {
                s.busy = false;
                if (state === s) sync();
            }
        }
        close(s.mode === 'signin' ? 'fresh' : 'cancelled');
    }

    function closeForLock() {
        if (!state) return;
        if (state.mode === 'signin') {
            // Do not resolve 'fresh' on lock, which would generate new keys behind the lock.
            state.envelope = null; state.kind = null; state.busy = false;
            state = null;
            const input = $(ID.secret); if (input) input.value = '';
            const retryBtn = $(ID.retry); if (retryBtn) retryBtn.hidden = true;
            setStatus(null);
            const modal = $(ID.modal);
            if (modal) { modal.removeAttribute('data-modal-persistent'); closeDialog(modal); }
            return;
        }
        close('cancelled');
    }

    function wire() {
        if (!doc) return;
        $(ID.open)?.addEventListener('click', () => { openFromSettings(); });
        $(ID.close)?.addEventListener('click', (e) => {
            e?.stopPropagation?.();
            if (!state || state.busy || state.mode === 'signin') return;
            close('cancelled');
        });
        $(ID.fromPod)?.addEventListener('click', fromPod);
        $(ID.fromFile)?.addEventListener('click', () => { const input = $(ID.file); if (input) { input.value = ''; input.click(); } });
        $(ID.file)?.addEventListener('change', (e) => { fromFile(e.target?.files?.[0]); });
        $(ID.retry)?.addEventListener('click', () => { retryPodLoad(); });
        $(ID.secret)?.addEventListener('input', () => {
            if ($(ID.secret)?.getAttribute?.('aria-invalid') === 'true') setStatus(null);
            sync();
        });
        $(ID.secret)?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
        $(ID.submit)?.addEventListener('click', () => { submit(); });
        $(ID.cancel)?.addEventListener('click', () => { cancel(); });
    }

    return { wire, offerAtSignIn, openFromSettings, retryPodLoad, fromPod, fromFile, useEnvelope, submit, cancel, close: closeForLock, isOpen: () => !!state };
}
