// Browser key backup settings (docs/KEY_BACKUP.md): create a v2 backup opened
// by a generated recovery code or a passphrase, save it to the pod, download it,
// or both, and delete the pod copy. Nothing happens unless the user asks.
//
// "Change code" re-encrypts the existing pod copy under a new code or passphrase
// (If-Match): the old one no longer opens it. Downloaded files keep their own.
//
// One background task: after this browser saves the pod copy, the derived
// backup key is kept in sealed storage (App Lock), and the pod copy is
// re-encrypted under it when the keys or included peers change. Downloaded
// files are snapshots and are never touched again.
//
// Host pieces are injected: `pod` (createKeyBackupPod), `argon2`,
// `collectAccount({ includePeers })` -> browser-account section,
// `collectRetired()` -> replaced X-Wing seeds (b64u, for the
// browser-retired-xwing section), `storage`
// (sealed appStorage) with `storageName()`, and the toast and confirm dialogs.

import { t } from './i18n.js';
import { closeDialog } from './focus-trap.js';
import { setFieldError } from './dialogs.js';
import { passphraseProblem, MIN_PASSPHRASE_CHARS } from './applock.js';
import { generateRecoveryCode, deriveBackupKey, encryptBackup, b64u, unb64uStrict, SECTION_BROWSER_ACCOUNT, retiredXwingSection } from './key-backup.js';
import { ed25519FromSeed, x25519FromSeed } from './seed-keys.js';

export const KEPT_KEY_NAME = 'proxion_key_backup_key';
const ID = {
    section: 'settings-key-backup', create: 'key-backup-create-btn', remove: 'key-backup-delete-btn', status: 'key-backup-status',
    presence: 'key-backup-presence', presenceRetry: 'key-backup-presence-retry', retry: 'key-backup-retry-btn',
    modal: 'key-backup-modal', codeStep: 'key-backup-code-step', code: 'key-backup-code', copy: 'key-backup-copy-btn',
    confirm: 'key-backup-confirm', usePassphrase: 'key-backup-use-passphrase', passStep: 'key-backup-passphrase-step',
    pass: 'key-backup-passphrase', passRule: 'key-backup-passphrase-rule', pass2: 'key-backup-passphrase-repeat', useCode: 'key-backup-use-code',
    peers: 'key-backup-peers', modalStatus: 'key-backup-modal-status', save: 'key-backup-save-btn',
    download: 'key-backup-download-btn', close: 'key-backup-close-btn',
    change: 'key-backup-change-btn', title: 'key-backup-title', changeNote: 'key-backup-change-note',
};

export class KeyBackupUnavailableError extends Error {
    constructor() { super('Keys are not ready for a backup'); this.name = 'KeyBackupUnavailableError'; }
}

/** proxion-key-backup-YYYYMMDD.json */
export function backupFileName(date = new Date()) {
    const pad = (n) => String(n).padStart(2, '0');
    return `proxion-key-backup-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}.json`;
}

/**
 * The browser-account section from exported seeds. Ed25519 and X25519 public
 * keys are recomputed from the seeds; the post-quantum ones come from the
 * loaded keys. Peers with a malformed cached key are left out. Throws
 * KeyBackupUnavailableError when a key is missing (not seed-held, or locked).
 */
export async function buildAccountSection({ webId, podRoot, epoch = 0, keys, pubs = {}, peers = null }) {
    const need = ['ed25519_seed', 'x25519_priv', 'xwing_seed', 'mldsa87_seed'];
    if (!webId || !podRoot || !keys || need.some(k => !unb64uStrict(keys[k], 32))) throw new KeyBackupUnavailableError();
    if (!unb64uStrict(pubs.xwing, 1665) || !unb64uStrict(pubs.mldsa87, 2592)) throw new KeyBackupUnavailableError();
    const ed = unb64uStrict(keys.ed25519_seed, 32), x = unb64uStrict(keys.x25519_priv, 32);
    let edPub, xPub;
    try {
        edPub = b64u((await ed25519FromSeed(ed)).pubBytes);
        xPub = (await x25519FromSeed(x)).pub;
    } finally { ed.fill(0); x.fill(0); }
    const section = {
        type: SECTION_BROWSER_ACCOUNT, webId, podRoot, epoch,
        keys: Object.fromEntries(need.map(k => [k, keys[k]])),
        pubs: { ed25519: edPub, x25519: xPub, xwing: pubs.xwing, mldsa87: pubs.mldsa87 },
    };
    if (peers) {
        const kept = {};
        for (const [id, p] of Object.entries(peers)) {
            if (!id || id.length > 2048 || !unb64uStrict(p?.x25519, 32)) continue;
            const xwing = unb64uStrict(p.xwing, 1665) ? { xwing: p.xwing } : {};
            kept[id] = { x25519: p.x25519, ...xwing, verified: p.verified === true };
            if (Object.keys(kept).length >= 2000) break;
        }
        section.peers = kept;
    }
    return section;
}

// What a backup holds: the account section, and the retired X-Wing seeds when
// there are any (a key backup made after "Replace my keys" keeps old rooms readable).
async function backupSections(collectAccount, collectRetired, includePeers) {
    const section = await collectAccount({ includePeers });
    const retired = retiredXwingSection(await collectRetired());
    return { section, sections: retired ? [section, retired] : [section], retired };
}

// The digest of the account section alone when there is nothing else, as before.
async function digestOf(section, retired = null) {
    const bytes = new TextEncoder().encode(JSON.stringify(retired ? [section, retired] : section));
    try { return b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))); } finally { bytes.fill(0); }
}

function saveFile(doc, envelope, name) {
    const url = URL.createObjectURL(new Blob([envelope], { type: 'application/json' }));
    const a = doc.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function createKeyBackupUi({ doc = globalThis.document, pod, argon2, collectAccount, collectRetired = async () => [], storage, storageName = () => KEPT_KEY_NAME,
    canKeepKey = () => true, showToast = () => {}, showCopyModal = null, showConfirm, enabled = () => true, download = saveFile, now = () => new Date(),
    // False while this browser's keys were restored on another device (e2e.js
    // mayPublishKeys): the pod copy is then left as the other device wrote it.
    mayRefresh = async () => true }) {
    const $ = (id) => doc?.getElementById?.(id) || null;
    const confirmAsync = (message, opts) => new Promise((resolve) => {
        if (!showConfirm) { resolve(true); return; }
        showConfirm(message, () => resolve(true), () => resolve(false), opts);
    });
    let state = null;      // the open dialog: { code, mode, change, derived, envelope, envelopePeers, digest, webId, busy }
    let refreshDigest = null;
    let presenceSeq = 0;
    let retryAction = null;

    // ── kept (sealed) derived key ───────────────────────────────────────────
    function readKept() {
        try {
            const k = JSON.parse(storage?.getItem(storageName()) || 'null');
            if (!k || k.v !== 1 || !unb64uStrict(k.key, 32) || !unb64uStrict(k.salt, 16)) return null;
            return k;
        } catch { return null; }
    }
    async function keep(derived, { webId, peers, digest }) {
        if (!storage || !canKeepKey()) return false;
        const record = JSON.stringify({ v: 1, key: b64u(derived.key), salt: b64u(derived.kdf.salt), m: derived.kdf.m, t: derived.kdf.t,
            p: derived.kdf.p, secret: derived.secretKind, peers: !!peers, webId, digest });
        try {
            if (storage.setItemDurable) await storage.setItemDurable(storageName(), record);
            else storage.setItem(storageName(), record);
            return true;
        } catch { return false; }
    }
    function forgetKept() { try { storage?.removeItem(storageName()); } catch { /* nothing kept */ } }
    const derivedFrom = (k) => ({ key: unb64uStrict(k.key, 32), kdf: { m: k.m, t: k.t, p: k.p, salt: unb64uStrict(k.salt, 16) }, secretKind: k.secret });

    // ── dialog ──────────────────────────────────────────────────────────────
    function setStatus(id, key, { error = false } = {}) {
        const el = $(id);
        if (!el) return;
        el.textContent = key ? t(key) : '';
        el.setAttribute?.('role', error ? 'alert' : 'status');
        if (error) el.removeAttribute?.('aria-live');
        else el.setAttribute?.('aria-live', 'polite');
        el.classList?.toggle('field-error', !!error);
    }
    function setStatusRetry(action) {
        retryAction = action || null;
        const btn = $(ID.retry);
        if (btn) btn.hidden = !retryAction;
        if (retryAction) {
            const pb = $(ID.presenceRetry);
            if (pb) pb.hidden = true;
        }
    }
    function setPresence(key, { error = false, retry = false } = {}) {
        setStatus(ID.presence, key, { error });
        const pb = $(ID.presenceRetry);
        if (pb) pb.hidden = !retry;
        if (retry) setStatusRetry(null);
    }
    async function refreshStatus() {
        if (!enabled()) return null;
        const seq = ++presenceSeq;
        setPresence('keyBackup.checking');
        let existing;
        try { existing = await pod.load(); } catch { existing = { error: 'unavailable' }; }
        if (seq !== presenceSeq) return null;
        if (existing === null) { setPresence('keyBackup.podAbsent'); return { present: false }; }
        if (existing.error) { setPresence('keyBackup.podUnavailable', { error: true, retry: true }); return { error: existing.error }; }
        setPresence('keyBackup.podPresent');
        return { present: true };
    }
    const passphraseOk = () => {
        const a = $(ID.pass)?.value || '', b = $(ID.pass2)?.value || '';
        return !passphraseProblem(a) && a === b;
    };
    function syncButtons() {
        if (!state) return;
        const ready = !state.busy && (state.mode === 'code' ? !!$(ID.confirm)?.checked : passphraseOk());
        for (const id of [ID.save, ID.download]) { const b = $(id); if (b) b.disabled = !ready; }
        const pass = $(ID.pass), pass2 = $(ID.pass2);
        if (state.mode === 'passphrase') {
            if (pass) {
                const problem = pass.value ? passphraseProblem(pass.value) : null;
                setFieldError(pass, problem ? t(problem, { min: MIN_PASSPHRASE_CHARS }) : '', doc);
            }
            if (pass2) {
                const mismatch = !!pass2.value && pass2.value !== (pass?.value || '');
                setFieldError(pass2, mismatch ? t('keyBackup.passphraseMismatch') : '', doc);
            }
        }
    }
    function dropSecret() {
        if (!state) return;
        state.derived?.key?.fill(0);
        state.derived = null; state.envelope = null;
    }
    function setMode(mode) {
        if (!state || state.busy) return;
        dropSecret();
        state.mode = mode;
        const codeStep = $(ID.codeStep), passStep = $(ID.passStep);
        if (codeStep) codeStep.hidden = mode !== 'code';
        if (passStep) passStep.hidden = mode !== 'passphrase';
        if (mode === 'code') {
            const p = $(ID.pass), p2 = $(ID.pass2);
            if (p) { p.value = ''; setFieldError(p, '', doc); }
            if (p2) { p2.value = ''; setFieldError(p2, '', doc); }
        } else {
            const cb = $(ID.confirm); if (cb) cb.checked = false;
            const rule = $(ID.passRule); if (rule) rule.textContent = t('applock.passphraseRule', { min: MIN_PASSPHRASE_CHARS });
        }
        setStatus(ID.modalStatus, null);
        ($(mode === 'code' ? ID.confirm : ID.pass))?.focus?.();
        syncButtons();
    }

    function open({ change = false, peers: includePeers = false } = {}) {
        if (!enabled() || state) return;
        state = { code: generateRecoveryCode(), mode: 'code', change, derived: null, envelope: null, envelopePeers: null, busy: false };
        const codeEl = $(ID.code);
        if (codeEl) codeEl.textContent = state.code.formatted;
        const cb = $(ID.confirm); if (cb) cb.checked = false;
        const peers = $(ID.peers); if (peers) peers.checked = !!includePeers;
        const codeStep = $(ID.codeStep), passStep = $(ID.passStep);
        if (codeStep) codeStep.hidden = false;
        if (passStep) passStep.hidden = true;
        const rule = $(ID.passRule);
        if (rule) rule.textContent = t('applock.passphraseRule', { min: MIN_PASSPHRASE_CHARS });
        // Changing the code is for the pod copy only: no file from this dialog.
        const title = $(ID.title);
        if (title) { title.setAttribute('data-i18n', change ? 'keyBackup.changeCode' : 'keyBackup.create'); title.textContent = t(change ? 'keyBackup.changeCode' : 'keyBackup.create'); }
        const note = $(ID.changeNote); if (note) note.hidden = !change;
        const downloadBtn = $(ID.download); if (downloadBtn) downloadBtn.hidden = change;
        setStatus(ID.modalStatus, null);
        syncButtons();
        const modal = $(ID.modal);
        if (modal) modal.style.display = 'flex';
        $(ID.copy)?.focus?.();
    }

    // "Change code": only when the pod holds a copy. The peers choice of the
    // kept key (this browser's last save) is the default.
    let checking = false;
    async function openChange() {
        if (!enabled() || state || checking) return;
        checking = true;
        const btn = $(ID.change); if (btn) btn.disabled = true;
        setStatusRetry(null);
        setStatus(ID.status, 'keyBackup.checking');
        try {
            let existing;
            try { existing = await pod.load(); } catch { existing = { error: 'unavailable' }; }
            if (state) return;
            presenceSeq++;
            if (existing === null) {
                setPresence('keyBackup.podAbsent');
                setStatus(ID.status, 'keyBackup.noPodCopy');
                return;
            }
            if (existing.error) {
                setPresence('keyBackup.podUnavailable', { error: true });
                setStatus(ID.status, 'keyBackup.podUnavailable', { error: true });
                setStatusRetry(() => openChange());
                return;
            }
            setPresence('keyBackup.podPresent');
            setStatus(ID.status, null);
            open({ change: true, peers: !!readKept()?.peers });
        } finally { checking = false; if (btn) btn.disabled = false; }
    }

    function close() {
        if (!state) return;
        dropSecret();
        state = null;
        const codeEl = $(ID.code); if (codeEl) codeEl.textContent = '';
        for (const id of [ID.pass, ID.pass2]) { const el = $(id); if (el) { el.value = ''; setFieldError(el, '', doc); } }
        setStatus(ID.modalStatus, null);
        const title = $(ID.title);
        if (title) { title.setAttribute('data-i18n', 'keyBackup.create'); title.textContent = t('keyBackup.create'); }
        const note = $(ID.changeNote); if (note) note.hidden = true;
        const downloadBtn = $(ID.download); if (downloadBtn) downloadBtn.hidden = false;
        const modal = $(ID.modal);
        if (modal) closeDialog(modal);
    }

    // The envelope for the current secret and peers choice; Argon2id runs once per secret.
    async function prepare(s) {
        const includePeers = !!$(ID.peers)?.checked;
        if (s.envelope && s.envelopePeers === includePeers) return s.envelope;
        if (!s.derived) {
            setStatus(ID.modalStatus, 'keyBackup.encrypting');
            const secret = s.mode === 'code' ? s.code.normalised : $(ID.pass)?.value || '';
            const derived = await deriveBackupKey({ secret, secretKind: s.mode, argon2 });
            if (state !== s) { derived.key.fill(0); throw Error('closed'); }
            s.derived = derived;
        }
        const { section, sections, retired } = await backupSections(collectAccount, collectRetired, includePeers);
        if (state !== s) throw Error('closed');
        s.envelope = await encryptBackup({ plaintextObject: { sections }, derived: s.derived });
        s.envelopePeers = includePeers;
        s.webId = section.webId;
        s.digest = await digestOf(section, retired);
        return s.envelope;
    }

    async function run(s, work) {
        if (!s || s.busy) return;
        s.busy = true; syncButtons();
        try { await work(); } catch (err) {
            if (state === s) {
                if (err?.message !== 'closed') console.warn('[Proxion] key backup failed:', err);
                setStatus(ID.modalStatus, err instanceof KeyBackupUnavailableError ? 'keyBackup.keysUnavailable' : 'keyBackup.failed', { error: true });
            }
        } finally { s.busy = false; if (state === s) syncButtons(); }
    }

    // Change code: replace the pod copy that is there now (If-Match on its
    // current etag; one retry after re-reading if another device wrote first).
    async function replacePodCopy(s, envelope) {
        for (let attempt = 0; ; attempt++) {
            const existing = await pod.load();
            if (state !== s) return null;
            if (existing === null) return { ok: false, reason: 'missing' };
            if (existing.error) return { ok: false, reason: existing.error };
            const result = await pod.save(envelope, { etag: existing.etag || null });
            if (result.reason !== 'conflict' || attempt) return result;
        }
    }

    async function saveToPod() {
        const s = state;
        await run(s, async () => {
            const envelope = await prepare(s);
            setStatus(ID.modalStatus, 'keyBackup.saving');
            if (s.change) {
                const result = await replacePodCopy(s, envelope);
                if (!result || state !== s) return;
                if (!result.ok) {
                    setStatus(ID.modalStatus, result.reason === 'missing' ? 'keyBackup.noPodCopy' : 'keyBackup.changeSaveFailed', { error: true });
                    return;
                }
                pod.cancelRefresh?.();
                if (!(await keep(s.derived, { webId: s.webId, peers: s.envelopePeers, digest: s.digest }))) forgetKept();
                presenceSeq++; setPresence('keyBackup.podPresent');
                if (state === s) setStatus(ID.modalStatus, 'keyBackup.codeChanged');
                return;
            }
            let result = await pod.save(envelope);
            if (result.reason === 'conflict') {
                if (!(await confirmAsync(t('keyBackup.replaceBody'), { title: t('keyBackup.replaceTitle'), confirmLabel: t('keyBackup.replaceVerb'), danger: true }))) {
                    if (state === s) setStatus(ID.modalStatus, null);
                    return;
                }
                if (state !== s) return;
                const existing = await pod.load();
                if (existing && existing.error) result = { ok: false, reason: existing.error };
                else result = await pod.save(envelope, { etag: existing?.etag || null });
            }
            if (state !== s) return;
            if (!result.ok) { setStatus(ID.modalStatus, 'keyBackup.saveFailed', { error: true }); return; }
            pod.cancelRefresh?.();
            if (!(await keep(s.derived, { webId: s.webId, peers: s.envelopePeers, digest: s.digest }))) forgetKept();
            presenceSeq++; setPresence('keyBackup.podPresent');
            if (state === s) setStatus(ID.modalStatus, 'keyBackup.saved');
        });
    }

    async function downloadFile() {
        const s = state;
        if (s?.change) return;
        await run(s, async () => {
            const envelope = await prepare(s);
            if (state !== s) return;
            download(doc, envelope, backupFileName(now()));
            setStatus(ID.modalStatus, 'keyBackup.downloaded');
        });
    }

    // ── delete the pod copy ─────────────────────────────────────────────────
    let removing = false;
    // `ask: false` when the caller has already asked (after replacing keys).
    async function removePodCopy({ ask = true } = {}) {
        if (!enabled() || removing) return null;
        removing = true;
        const btn = $(ID.remove); if (btn) btn.disabled = true;
        setStatusRetry(null);
        try {
            if (ask) {
                setStatus(ID.status, 'keyBackup.checking');
                let existing;
                try { existing = await pod.load(); } catch { existing = { error: 'unavailable' }; }
                presenceSeq++;
                if (existing === null) {
                    setPresence('keyBackup.podAbsent');
                    setStatus(ID.status, 'keyBackup.noPodCopy');
                    return { ok: true, existed: false };
                }
                if (existing.error) {
                    setPresence('keyBackup.podUnavailable', { error: true });
                    setStatus(ID.status, 'keyBackup.podUnavailable', { error: true });
                    setStatusRetry(() => removePodCopy({ ask: true }));
                    return { ok: false, reason: existing.error };
                }
                setPresence('keyBackup.podPresent');
                setStatus(ID.status, null);
                const yes = await confirmAsync(t('keyBackup.deleteBody'), { title: t('keyBackup.deleteTitle'), confirmLabel: t('keyBackup.deleteVerb'), danger: true });
                if (!yes) return null;
            }
            pod.cancelRefresh?.();
            const result = await pod.remove();
            if (result.ok) {
                forgetKept();
                presenceSeq++; setPresence('keyBackup.podAbsent');
                setStatus(ID.status, result.existed ? 'keyBackup.deleted' : 'keyBackup.noPodCopy');
            } else setStatus(ID.status, 'keyBackup.deleteFailed', { error: true });
            return result;
        } finally { removing = false; if (btn) btn.disabled = false; }
    }

    // ── background refresh of the pod copy ──────────────────────────────────
    /**
     * Re-encrypts the pod copy when what it holds has changed, using the kept
     * key. Does nothing when this browser did not save the pod copy. A pod copy
     * deleted elsewhere is not recreated; the kept key is then forgotten.
     */
    async function keysMayHaveChanged() {
        if (!enabled()) return null;
        const kept = readKept();
        if (!kept || !(await mayRefresh())) return null;
        let collected;
        try { collected = await backupSections(collectAccount, collectRetired, kept.peers); } catch { return null; }
        if (collected.section.webId !== kept.webId) return null;
        if ((await digestOf(collected.section, collected.retired)) === kept.digest) return { ok: true, unchanged: true };
        const result = await pod.scheduleRefresh(async () => {
            if (!(await mayRefresh())) throw new KeyBackupUnavailableError();
            const latest = await backupSections(collectAccount, collectRetired, kept.peers);
            const derived = derivedFrom(kept);
            try {
                const envelope = await encryptBackup({ plaintextObject: { sections: latest.sections }, derived });
                refreshDigest = await digestOf(latest.section, latest.retired);
                return envelope;
            } finally { derived.key.fill(0); }
        });
        const current = readKept();
        if (result?.ok && current?.key === kept.key && refreshDigest) {
            await keep(derivedFrom(current), { webId: current.webId, peers: current.peers, digest: refreshDigest });
        } else if (result?.reason === 'missing' && current?.key === kept.key) forgetKept();
        return result;
    }

    function wire() {
        if (!enabled() || !doc) return;
        $(ID.create)?.addEventListener('click', () => open());
        $(ID.change)?.addEventListener('click', () => { openChange(); });
        $(ID.remove)?.addEventListener('click', () => { removePodCopy(); });
        $(ID.copy)?.addEventListener('click', () => {
            if (!state) return;
            const text = state.code.formatted;
            const onFail = () => {
                if (showCopyModal) showCopyModal(text);
                else showToast(t('keyBackup.copyFailed'), 'error');
            };
            if (globalThis.navigator?.clipboard?.writeText) {
                globalThis.navigator.clipboard.writeText(text).then(() => showToast(t('recovery.copied')), onFail);
            } else {
                onFail();
            }
        });
        $(ID.presenceRetry)?.addEventListener('click', () => { refreshStatus(); });
        $(ID.retry)?.addEventListener('click', () => { const fn = retryAction; setStatusRetry(null); fn?.(); });
        $(ID.confirm)?.addEventListener('change', syncButtons);
        const onPassKeydown = (e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            if (!state || state.busy || state.mode !== 'passphrase') return;
            const pass = $(ID.pass), pass2 = $(ID.pass2);
            const problem = passphraseProblem(pass?.value || '');
            if (problem) {
                setFieldError(pass, t(problem, { min: MIN_PASSPHRASE_CHARS }), doc);
                pass?.focus?.();
                return;
            }
            if (passphraseOk()) { saveToPod(); return; }
            pass2?.focus?.();
        };
        $(ID.pass)?.addEventListener('input', () => { dropSecret(); syncButtons(); });
        $(ID.pass)?.addEventListener('keydown', onPassKeydown);
        $(ID.pass2)?.addEventListener('input', syncButtons);
        $(ID.pass2)?.addEventListener('keydown', onPassKeydown);
        $(ID.usePassphrase)?.addEventListener('click', () => setMode('passphrase'));
        $(ID.useCode)?.addEventListener('click', () => setMode('code'));
        $(ID.save)?.addEventListener('click', () => { saveToPod(); });
        $(ID.download)?.addEventListener('click', () => { downloadFile(); });
        $(ID.close)?.addEventListener('click', close);
    }

    return { wire, open, openChange, close, saveToPod, downloadFile, removePodCopy, refreshStatus, keysMayHaveChanged, forgetKept, isOpen: () => !!state };
}
