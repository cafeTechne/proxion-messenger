// recovery.js — identity recovery-kit UX (E1): generated recovery codes and
// the download / verify / restore flows around the gateway's /backup and
// /restore endpoints.
//
// A factory like the other modules: host helpers (showToast, showPromptModal)
// are injected; wireRecovery() attaches all listeners (settings buttons, the
// recovery-kit modal, the verify flow, and the onboarding entry points).
//
// Design note — generated codes, not user passphrases: the old flow asked the
// user to invent a passphrase, which in practice is weak and forgettable. We
// now generate a ~98-bit code from an unambiguous, language-neutral alphabet
// and make the user confirm they stored it before the kit downloads. "Use my
// own passphrase" remains as an escape hatch, and restore/verify still accept
// legacy free-form passphrases.

import { t } from './i18n.js';
import { gatewayUrl } from './util.js';
import { appStorage } from './sealed-local.js';
import { closeDialog } from './focus-trap.js';

// Digits + uppercase minus lookalikes (0, 1, I, L, O, U): 30 chars.
export const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_GROUPS = 5;
const GROUP_LEN = 4;

// XXXX-XXXX-XXXX-XXXX-XXXX — 20 chars × log2(30) ≈ 98 bits of entropy.
export function generateRecoveryCode() {
    const need = CODE_GROUPS * GROUP_LEN;
    const chars = [];
    while (chars.length < need) {
        const buf = new Uint8Array(need * 2);
        crypto.getRandomValues(buf);
        for (const b of buf) {
            if (chars.length >= need) break;
            // Rejection-sample: 240 = 8×30, so b % 30 is unbiased below 240.
            if (b < 240) chars.push(CODE_ALPHABET[b % 30]);
        }
    }
    const groups = [];
    for (let i = 0; i < CODE_GROUPS; i++) {
        groups.push(chars.slice(i * GROUP_LEN, (i + 1) * GROUP_LEN).join(""));
    }
    return groups.join("-");
}

// Returns the canonical XXXX-XXXX-… form if the input is a recovery code
// (any case, any/no separators), or null if it isn't one — callers then treat
// the input as a legacy free-form passphrase and send it verbatim.
export function normalizeRecoveryCode(raw) {
    const stripped = (raw || "").toUpperCase().replace(/[^0-9A-Z]/g, "");
    if (stripped.length !== CODE_GROUPS * GROUP_LEN) return null;
    for (const c of stripped) {
        if (!CODE_ALPHABET.includes(c)) return null;
    }
    const groups = [];
    for (let i = 0; i < CODE_GROUPS; i++) {
        groups.push(stripped.slice(i * GROUP_LEN, (i + 1) * GROUP_LEN));
    }
    return groups.join("-");
}

// Recovery code or legacy passphrase → the exact string to send the gateway.
export function passphraseFromInput(raw) {
    return normalizeRecoveryCode(raw) ?? raw;
}

// Friendly copy for a failed /backup, /restore or verify request, by HTTP
// status (null for a network error). The raw status or exception text is
// never shown: it means nothing to the user.
export function recoveryErrorKey(op, status) {
    if (status === 429) return 'recovery.tooManyAttempts';
    if (op === 'backup') {
        if (status === 401) return 'backup.needPassphrase';
        if (status === 403) return 'backup.localOnly';
        return 'backup.failedGeneric';
    }
    if (status === 403) return 'restore.localOnly';
    if (op === 'verify') return 'recovery.verifyFailed';
    if (status === 401) return 'restore.needPassphrase';
    return 'restore.failedGeneric';
}

// Friendly copy for a failed /import, by HTTP status (null for a network
// error) and the gateway's error code.
export function importErrorKey(status, code) {
    if (status === 429) return 'recovery.tooManyAttempts';
    if (status === 403) return 'import.localOnly';
    if (code === 'invalid_import_file') return 'import.notAnExport';
    if (code === 'restore_kit_first') return 'import.restoreKitFirst';
    return 'import.failedGeneric';
}

export function createRecovery({ showToast, showPromptModal, showConfirm, enabled = () => true }) {
    let _code = null;

    function _authHeaders(extra = {}) {
        const apiToken = document.querySelector('meta[name="x-api-token"]')?.content || '';
        const headers = { ...extra };
        if (apiToken) headers['Authorization'] = 'Bearer ' + apiToken;
        return headers;
    }

    function _markBackedUp() {
        try { appStorage.setItem('proxion_backup_downloaded', Date.now().toString()); } catch { /* The kit has already downloaded; only the reminder flag is unavailable. */ }
        document.getElementById('backup-nudge')?.classList.remove('visible');
    }

    async function _downloadKit(passphrase) {
        try {
            const resp = await fetch(gatewayUrl('/backup'),
                { headers: _authHeaders({ 'x-proxion-passphrase': passphrase }) });
            if (!resp.ok) { showToast(t(recoveryErrorKey('backup', resp.status)), 'error'); return false; }
            const blob = await resp.blob();
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            const d = new Date();
            const stamp = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
            a.href = url;
            a.download = `proxion-recovery-kit-${stamp}.json`;
            a.click();
            URL.revokeObjectURL(url);
            _markBackedUp();
            showToast(t('backup.downloaded'), 'success');
            return true;
        } catch (e) {
            console.warn('[Proxion] backup failed:', e);
            showToast(t(recoveryErrorKey('backup', null)), 'error');
            return false;
        }
    }

    // ── Recovery-kit modal (generated-code flow) ────────────────────────────
    function openKitModal() {
        if (!enabled()) return;
        _code = generateRecoveryCode();
        const codeEl = document.getElementById('recovery-code-display');
        if (codeEl) codeEl.textContent = _code;
        const cb = document.getElementById('recovery-confirm-saved');
        if (cb) cb.checked = false;
        _setDownloadEnabled(false);
        const modal = document.getElementById('recovery-kit-modal');
        if (modal) modal.style.display = 'flex';
    }

    function _closeKitModal() {
        const modal = document.getElementById('recovery-kit-modal');
        if (modal) closeDialog(modal);
        // Drop the code from the DOM once the modal closes (shown only once).
        const codeEl = document.getElementById('recovery-code-display');
        if (codeEl) codeEl.textContent = '';
        const cb = document.getElementById('recovery-confirm-saved');
        if (cb) cb.checked = false;
        _setDownloadEnabled(false);
        _code = null;
    }

    function _setDownloadEnabled(on) {
        const btn = document.getElementById('recovery-download-btn');
        if (!btn) return;
        btn.disabled = !on;
    }

    // ── Verify (dry-run restore: proves the kit + code decrypt, no key change) ──
    async function _verifyKit(file) {
        const raw = await showPromptModal(t('recovery.verifyPrompt'), { type: 'password', required: true });
        if (!raw) return;
        const pp = passphraseFromInput(raw);
        try {
            const data = await file.arrayBuffer();
            const resp = await fetch(gatewayUrl('/restore?dry_run=1'), {
                method: 'POST',
                headers: _authHeaders({ 'Content-Type': 'application/json', 'x-proxion-passphrase': pp }),
                body: data,
            });
            const body = await resp.json().catch(() => ({}));
            if (resp.ok && body.valid) showToast(t('recovery.verifyOk'), 'success');
            else {
                if (body.error) console.warn('[Proxion] kit verify failed:', body.error);
                showToast(t(recoveryErrorKey('verify', resp.status)), 'error');
            }
        } catch (e) {
            console.warn('[Proxion] kit verify failed:', e);
            showToast(t(recoveryErrorKey('verify', null)), 'error');
        }
    }

    // ── Restore (shared by the settings button and the onboarding entry) ────
    async function _restoreKit(file, getSocket) {
        const raw = await showPromptModal(t('recovery.restorePrompt'), { type: 'password', required: true });
        if (!raw) return;
        const pp = passphraseFromInput(raw);
        try {
            const data = await file.arrayBuffer();
            const resp = await fetch(gatewayUrl('/restore'), {
                method: 'POST',
                headers: _authHeaders({ 'Content-Type': 'application/json', 'x-proxion-passphrase': pp }),
                body: data,
            });
            if (!resp.ok) { showToast(t(recoveryErrorKey('restore', resp.status)), 'error'); return; }
            showToast(t('restore.done'), 'success');
            setTimeout(() => { getSocket?.()?.close(); }, 1000);
        } catch (err) {
            console.warn('[Proxion] restore failed:', err);
            showToast(t(recoveryErrorKey('restore', null)), 'error');
        }
    }

    function wireRecovery({ getSocket } = {}) {
        if (!enabled()) return;
        // Settings: download → generated-code modal
        document.getElementById('settings-backup-btn')?.addEventListener('click', openKitModal);

        // Modal internals
        document.getElementById('recovery-copy-btn')?.addEventListener('click', () => {
            if (!_code) return;
            navigator.clipboard.writeText(_code)
                .then(() => showToast(t('recovery.copied')))
                .catch(() => {});
        });
        document.getElementById('recovery-confirm-saved')?.addEventListener('change', (e) => {
            _setDownloadEnabled(e.target.checked);
        });
        document.getElementById('recovery-download-btn')?.addEventListener('click', async () => {
            if (!_code) return;
            if (await _downloadKit(_code)) _closeKitModal();
        });
        document.getElementById('recovery-custom-pp')?.addEventListener('click', async (e) => {
            e.preventDefault();
            _closeKitModal();
            const pp = await showPromptModal(t('prompt.choosePassphrase'), { type: 'password', required: true });
            if (pp) await _downloadKit(pp);
        });
        document.getElementById('recovery-cancel-btn')?.addEventListener('click', _closeKitModal);

        // Settings: verify
        document.getElementById('settings-verify-btn')?.addEventListener('click', () => {
            document.getElementById('settings-verify-input')?.click();
        });
        document.getElementById('settings-verify-input')?.addEventListener('change', async (e) => {
            const file = e.target.files?.[0];
            if (file) await _verifyKit(file);
            e.target.value = '';
        });

        // Settings: restore
        // Restoring replaces the identity on this device, so say so before the
        // file picker opens. (The onboarding entry below skips this: a
        // first-run identity has nothing worth keeping yet.)
        document.getElementById('settings-restore-btn')?.addEventListener('click', () => {
            const pick = () => document.getElementById('settings-restore-input')?.click();
            if (!showConfirm) { pick(); return; }
            showConfirm(t('confirm.restore.body'), pick, null, {
                title: t('confirm.restore.title'), confirmLabel: t('confirm.restore.verb'), danger: true,
            });
        });
        document.getElementById('settings-restore-input')?.addEventListener('change', async (e) => {
            const file = e.target.files?.[0];
            if (file) await _restoreKit(file, getSocket);
            e.target.value = '';
        });

        // Onboarding: "Restore from a recovery kit" on the welcome step reuses
        // the settings restore input; "Save recovery kit" on the final step
        // opens the same generated-code modal.
        document.getElementById('ob-restore-kit')?.addEventListener('click', (e) => {
            e.preventDefault();
            document.getElementById('settings-restore-input')?.click();
        });
        document.getElementById('ob-save-kit-btn')?.addEventListener('click', openKitModal);
    }

    return { openKitModal, closeKitModal: _closeKitModal, wireRecovery };
}
