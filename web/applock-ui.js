// App lock UI, boot gate, settings panel, and idle/visibility relock controller.
//
// Every account has an app lock. At boot, before any store, socket or database
// opens, the gate shows the setup screen when this device has no lock yet, or
// the lock screen when it is locked. Neither can be dismissed.
import { passphraseProblem, MIN_PASSPHRASE_CHARS } from './applock.js';

const isLoopback = host => host === 'localhost' || host === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host || '');
const PAINT_WAIT_MS = 100;

/**
 * Test-only: browser smokes inject window.__proxionAppLockTestPassphrase from an
 * init script so a fresh profile sets up (and reloads unlock) with a fixed
 * passphrase. Honoured only on a loopback page; nothing in the app sets it.
 */
export function appLockTestPassphrase(win) {
    const value = win?.__proxionAppLockTestPassphrase;
    return typeof value === 'string' && value && isLoopback(win.location?.hostname) ? value : '';
}

export function createAppLockUi({
    appLock,
    setAllSealers,
    // Seals records that are still stored plain (written before this device had
    // a lock); called with the open sealer before the stores get it.
    sealLeftovers = async () => {},
    // Opens the sealed localStorage (sealed-local.js) with the sealer; the
    // early gate calls only this, before any other store exists.
    openStorage = async () => {},
    clearCaches = () => {},
    closeSensitiveDialogs = () => {},
    showConfirm,
    showToast,
    t,
    onWiped = () => window.location.reload(),
    doc = document,
    win = window,
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = id => clearTimeout(id),
}) {
    let screenWired = false;
    let setupWired = false;
    let retryTimer = null;
    let hiddenTimer = null;
    let hiddenAt = 0;
    let bootResolve = null;
    let openOnly = false;

    const el = id => doc.getElementById(id);

    function clearRetryTimer() {
        if (retryTimer != null) { clearTimer(retryTimer); retryTimer = null; }
    }

    function updateRetryUi() {
        clearRetryTimer();
        const errEl = el('app-lock-error');
        const submitBtn = el('app-lock-submit');
        const st = appLock.state();
        if (st.retryAt > now()) {
            const secs = Math.max(1, Math.ceil((st.retryAt - now()) / 1000));
            if (errEl) errEl.textContent = t('applock.retryWait', { seconds: secs });
            if (submitBtn) submitBtn.disabled = true;
            retryTimer = setTimer(updateRetryUi, 250);
            return true;
        }
        if (submitBtn) submitBtn.disabled = false;
        return false;
    }

    function showLockScreen() {
        const screen = el('app-lock-screen');
        if (!screen) return;
        const st = appLock.state();
        // Requiring both: the passphrase form, then the device unlock on submit.
        const both = st.mode === 'both';
        const hasDevice = !both && st.methods.some(m => m.kind === 'prf');
        const hasPassphrase = both || st.methods.some(m => m.kind === 'passphrase');
        const bothHint = el('app-lock-both-hint');
        if (bothHint) bothHint.hidden = !both;
        const devBtn = el('app-lock-device-btn');
        const passInput = el('app-lock-passphrase');
        // Hidden text still counts in a description, so the hint joins only when shown.
        passInput?.setAttribute?.('aria-describedby', both ? 'app-lock-both-hint app-lock-error' : 'app-lock-error');
        const errEl = el('app-lock-error');
        if (devBtn) devBtn.hidden = !hasDevice;
        const form = el('app-lock-form');
        if (form) form.hidden = !hasPassphrase;
        if (passInput) passInput.value = '';
        if (errEl) errEl.textContent = '';
        screen.style.display = 'flex';
        updateRetryUi();
        if (hasDevice && devBtn) devBtn.focus();
        else passInput?.focus();
    }

    function setupError(text) {
        const errEl = el('app-lock-setup-error');
        if (errEl) errEl.textContent = text || '';
    }

    function showSetupScreen() {
        const screen = el('app-lock-setup-screen');
        if (!screen) return;
        const rule = el('app-lock-setup-rule');
        if (rule) rule.textContent = t('applock.passphraseRule', { min: MIN_PASSPHRASE_CHARS });
        const devBtn = el('app-lock-setup-device-btn');
        if (devBtn) devBtn.hidden = typeof win.PublicKeyCredential === 'undefined';
        setupError('');
        screen.style.display = 'flex';
        el('app-lock-setup-passphrase')?.focus();
    }

    function hideSetupScreen() {
        const screen = el('app-lock-setup-screen');
        for (const id of ['app-lock-setup-passphrase', 'app-lock-setup-confirm']) {
            const input = el(id);
            if (input) input.value = '';
        }
        setupError('');
        if (screen) screen.style.display = 'none';
    }

    // The key derivation runs on this thread for a second or two. Show the
    // status text, then let the browser paint it before the work starts.
    function setBusyText(id, text) {
        const node = el(id);
        if (!node) return;
        node.textContent = text;
        node.hidden = !text;
    }

    // A background tab may never run animation frames, so do not wait on
    // one for longer than a short timeout.
    async function paintBusy() {
        if (typeof win.requestAnimationFrame !== 'function') return;
        await new Promise(resolve => {
            let done = false;
            const finish = () => { if (!done) { done = true; resolve(); } };
            const timer = setTimeout(finish, PAINT_WAIT_MS);
            win.requestAnimationFrame(() => setTimeout(() => { clearTimeout(timer); finish(); }, 0));
        });
    }

    function setSetupBusy(busy) {
        for (const id of ['app-lock-setup-submit', 'app-lock-setup-device-btn']) {
            const btn = el(id);
            if (btn) btn.disabled = busy;
        }
        el('app-lock-setup-form')?.setAttribute?.('aria-busy', busy ? 'true' : 'false');
        setBusyText('app-lock-setup-busy', busy ? t('applock.settingUp') : '');
    }

    // Creates the lock (`start` resolves true once the vault exists and is
    // open), seals what is already stored, then lets the boot continue.
    async function finishSetup(start) {
        setSetupBusy(true);
        await paintBusy();
        try {
            let ok = false;
            // A vault made by an attempt whose later steps failed is reused.
            try { ok = appLock.state().unlocked || await start(); }
            catch (err) {
                const key = String(err?.message || '');
                setupError(t(key.startsWith('applock.') ? key : 'common.updateFailed'));
                return false;
            }
            if (!ok) { setupError(t('applock.deviceSetupUnsupported')); return false; }
            try { await completeUnlock(); }
            catch { setupError(t('common.updateFailed')); return false; }
            return true;
        } finally {
            setSetupBusy(false);
        }
    }

    function wireSetupScreen() {
        if (setupWired) return;
        setupWired = true;
        const form = el('app-lock-setup-form');
        const pass = el('app-lock-setup-passphrase');
        const confirm = el('app-lock-setup-confirm');
        pass?.addEventListener('input', () => setupError(''));
        confirm?.addEventListener('input', () => setupError(''));
        form?.addEventListener('submit', async e => {
            e.preventDefault();
            const p1 = pass?.value || '';
            const p2 = confirm?.value || '';
            const problem = passphraseProblem(p1);
            if (problem) {
                setupError(t(problem, { min: MIN_PASSPHRASE_CHARS }));
                pass?.focus();
                return;
            }
            if (p1 !== p2) {
                setupError(t('applock.passphraseMismatch'));
                confirm?.focus();
                return;
            }
            await finishSetup(() => appLock.enable(p1));
        });
        el('app-lock-setup-device-btn')?.addEventListener('click', () => finishSetup(() => appLock.enableWithDevice()));
    }

    function hideLockScreen() {
        clearRetryTimer();
        const screen = el('app-lock-screen');
        const passInput = el('app-lock-passphrase');
        const errEl = el('app-lock-error');
        if (passInput) passInput.value = '';
        if (errEl) errEl.textContent = '';
        if (screen) screen.style.display = 'none';
    }

    async function completeUnlock() {
        const sealer = appLock.sealer();
        if (openOnly) {
            openOnly = false;
            await openStorage(sealer);
        } else {
            try { await sealLeftovers(sealer); } catch { /* retried at the next unlock */ }
            await setAllSealers(sealer, { required: true });
        }
        hideLockScreen();
        hideSetupScreen();
        renderSettings();
        if (bootResolve) {
            const done = bootResolve;
            bootResolve = null;
            done(true);
        }
    }

    function wireLockScreen() {
        if (screenWired) return;
        screenWired = true;
        const form = el('app-lock-form');
        const passInput = el('app-lock-passphrase');
        const errEl = el('app-lock-error');
        const devBtn = el('app-lock-device-btn');
        const wipeBtn = el('app-lock-wipe-btn');

        passInput?.addEventListener('input', () => {
            if (errEl && appLock.state().retryAt <= now()) errEl.textContent = '';
        });

        form?.addEventListener('submit', async e => {
            e.preventDefault();
            if (updateRetryUi()) return;
            const pass = passInput?.value || '';
            if (!pass) {
                if (errEl) errEl.textContent = t('applock.passphraseRequired');
                passInput?.focus();
                return;
            }
            const both = appLock.state().mode === 'both';
            const submitBtn = el('app-lock-submit');
            if (submitBtn) submitBtn.disabled = true;
            form.setAttribute?.('aria-busy', 'true');
            setBusyText('app-lock-busy', t('applock.unlocking'));
            await paintBusy();
            let ok = false;
            // Busy until the unlock is complete, which at boot includes the
            // app finishing its load.
            try {
                ok = both ? await appLock.unlockBoth(pass) : await appLock.unlockPassphrase(pass);
                if (ok) await completeUnlock();
            } finally {
                if (submitBtn) submitBtn.disabled = false;
                form.setAttribute?.('aria-busy', 'false');
                setBusyText('app-lock-busy', '');
            }
            if (!ok && !updateRetryUi() && errEl) {
                // One message for either factor being wrong.
                errEl.textContent = t(both ? 'applock.bothFailed' : 'applock.wrongPassphrase');
                passInput?.select?.();
                passInput?.focus();
            }
        });

        devBtn?.addEventListener('click', async () => {
            if (devBtn.disabled) return;
            if (errEl) errEl.textContent = '';
            devBtn.disabled = true;
            setBusyText('app-lock-busy', t('applock.unlocking'));
            try {
                const ok = await appLock.unlockDevice();
                if (ok) {
                    await completeUnlock();
                } else if (errEl) {
                    errEl.textContent = t('applock.deviceFailed');
                }
            } finally {
                devBtn.disabled = false;
                setBusyText('app-lock-busy', '');
            }
        });

        wipeBtn?.addEventListener('click', () => {
            showConfirm(t('applock.wipeBody'), async () => {
                await appLock.wipe();
                hideLockScreen();
                onWiped();
            }, null, {
                title: t('applock.wipeTitle'),
                confirmLabel: t('applock.wipeConfirm'),
                checkLabel: t('applock.wipeCheck'),
                danger: true,
                aboveLock: true,
            });
        });
    }

    // With `openOnly`, the gate stops once the lock is open and only the sealed
    // localStorage has the sealer; a later call without it hands the sealer to
    // every other store.
    async function requireUnlockAtBoot({ openOnly: only = false } = {}) {
        openOnly = !!only;
        wireLockScreen();
        wireSetupScreen();
        if (!openOnly) await setAllSealers(null, { required: true });
        const st = appLock.state();
        if (st.enabled && st.unlocked) {
            await completeUnlock();
            return true;
        }
        const booted = new Promise(resolve => { bootResolve = resolve; });
        const testPass = appLockTestPassphrase(win);
        if (!st.enabled) {
            if (testPass && await finishSetup(async () => { const ok = await appLock.enable(testPass); appLock.setIdleMs(0); return ok; })) return booted;
            showSetupScreen();
        } else {
            if (testPass && await appLock.unlockPassphrase(testPass)) await completeUnlock();
            else showLockScreen();
        }
        return booted;
    }

    function renderSettings() {
        const onPanel = el('applock-on-panel');
        if (!onPanel) return;
        const st = appLock.state();
        onPanel.hidden = !st.enabled;
        if (!st.enabled) return;

        const idleSelect = el('applock-idle-select');
        if (idleSelect) idleSelect.value = String(appLock.idleMs());

        const both = st.mode === 'both';
        const bothStatus = el('applock-both-status');
        if (bothStatus) bothStatus.textContent = t(both ? 'applock.bothStatusBoth' : st.bothAvailable ? 'applock.bothStatusEither' : 'applock.bothUnavailable');
        const bothFields = el('applock-both-fields');
        if (bothFields) bothFields.hidden = !st.bothAvailable;
        const onBtn = el('applock-both-on-btn'), offBtn = el('applock-both-off-btn'), addBothBtn = el('applock-both-add-btn');
        if (onBtn) onBtn.hidden = both;
        if (offBtn) offBtn.hidden = !both;
        if (addBothBtn) addBothBtn.hidden = !both;
        // While both are required, a single-factor passphrase or device unlock
        // cannot be added: those controls give way to the ones above.
        const addDeviceBtn = el('applock-add-device-btn');
        if (addDeviceBtn) addDeviceBtn.hidden = both;
        const changeForm = el('applock-change-form');
        if (changeForm) changeForm.hidden = both;
        const changeRule = el('applock-change-rule');
        if (changeRule) changeRule.textContent = t('applock.passphraseRule', { min: MIN_PASSPHRASE_CHARS });

        const slotsEl = el('applock-device-slots');
        if (slotsEl) {
            const prfSlots = st.methods.filter(m => m.kind === (both ? 'both' : 'prf'));
            slotsEl.replaceChildren();
            // The last unlock method stays: without one nothing on this device opens.
            const removable = st.methods.length > 1;
            for (const [index, slot] of prfSlots.entries()) {
                const row = doc.createElement('div');
                row.className = 'settings-actions';
                const slotLabel = t('applock.deviceSlotLabel', { n: index + 1 });
                const label = doc.createElement('span');
                label.textContent = slotLabel;
                const rm = doc.createElement('button');
                rm.type = 'button';
                rm.className = 'btn btn--ghost btn--danger-text';
                rm.dataset.applockRemoveSlot = slot.id;
                rm.textContent = t('applock.removeSlot');
                rm.setAttribute('aria-label', t('applock.removeSlotLabel', { name: slotLabel }));
                rm.addEventListener('click', () => {
                    showConfirm(t('applock.removeSlotBody', { name: slotLabel }), () => {
                        try { appLock.removeMethod(slot.id); renderSettings(); }
                        catch { showToast(t('common.updateFailed'), 'error'); }
                    }, null, {
                        title: t('applock.removeSlotTitle'),
                        confirmLabel: t('applock.removeSlot'),
                        danger: true,
                    });
                });
                row.appendChild(label);
                if (removable) row.appendChild(rm);
                slotsEl.appendChild(row);
            }
        }
    }

    function wireSettings() {
        renderSettings();

        el('applock-lock-now-btn')?.addEventListener('click', () => {
            appLock.lock();
        });

        el('applock-add-device-btn')?.addEventListener('click', async () => {
            try {
                const ok = await appLock.addDeviceUnlock();
                showToast(t(ok ? 'applock.deviceAdded' : 'applock.deviceUnsupported'), ok ? undefined : 'error');
                renderSettings();
            } catch {
                showToast(t('applock.deviceUnsupported'), 'error');
            }
        });

        el('applock-idle-select')?.addEventListener('change', e => {
            const ms = Number(e.target.value);
            if (Number.isFinite(ms) && ms >= 0) appLock.setIdleMs(ms);
        });

        const bothForm = el('applock-both-form');
        const bothPass = el('applock-both-passphrase');
        const bothErr = el('applock-both-error');
        const setBothBusy = busy => {
            for (const id of ['applock-both-on-btn', 'applock-both-off-btn', 'applock-both-add-btn']) {
                const btn = el(id);
                if (btn) btn.disabled = busy;
            }
            bothForm?.setAttribute?.('aria-busy', busy ? 'true' : 'false');
        };
        // Runs one of the both-mode actions with the typed passphrase; the
        // action asks for the device unlock itself.
        async function runBoth(action) {
            if (bothErr) bothErr.textContent = '';
            const st = appLock.state();
            if (st.retryAt > now()) {
                if (bothErr) bothErr.textContent = t('applock.retryWait', { seconds: Math.max(1, Math.ceil((st.retryAt - now()) / 1000)) });
                return;
            }
            const pass = bothPass?.value || '';
            if (!pass) {
                if (bothErr) bothErr.textContent = t('applock.passphraseRequired');
                bothPass?.focus();
                return;
            }
            setBothBusy(true);
            let result = { ok: false };
            try { result = await action(pass); }
            catch { result = { ok: false }; }
            finally { setBothBusy(false); }
            if (!result.ok) {
                if (bothErr) bothErr.textContent = t(result.unsupported ? 'applock.deviceUnsupported' : 'applock.bothFailed');
                bothPass?.select?.();
                bothPass?.focus();
                return;
            }
            if (bothPass) bothPass.value = '';
            renderSettings();
            return result;
        }
        bothPass?.addEventListener('input', () => { if (bothErr) bothErr.textContent = ''; });
        bothForm?.addEventListener('submit', async e => {
            e.preventDefault();
            const both = appLock.state().mode === 'both';
            const result = await runBoth(pass => (both ? appLock.allowEither(pass) : appLock.requireBoth(pass)));
            if (!result) return;
            showToast(t(result.dropped > 0 ? 'applock.bothDropped' : both ? 'applock.bothDisabled' : 'applock.bothEnabled'));
            el(both ? 'applock-both-on-btn' : 'applock-both-off-btn')?.focus();
        });
        el('applock-both-add-btn')?.addEventListener('click', async () => {
            const result = await runBoth(pass => appLock.addDeviceUnlockBoth(pass));
            if (result) showToast(t('applock.deviceAdded'));
        });

        const changeForm = el('applock-change-form');
        const changePass = el('applock-change-passphrase');
        const changeConfirm = el('applock-change-confirm');
        const changeBtn = el('applock-change-btn');
        const changeErr = el('applock-change-error');
        const clearChangeError = () => {
            if (changeErr) changeErr.textContent = '';
            changePass?.removeAttribute?.('aria-invalid');
            changeConfirm?.removeAttribute?.('aria-invalid');
        };
        changePass?.addEventListener('input', clearChangeError);
        changeConfirm?.addEventListener('input', clearChangeError);
        changeForm?.addEventListener('submit', async e => {
            e.preventDefault();
            clearChangeError();
            if (changeBtn?.disabled) return;
            const p1 = changePass?.value || '';
            const p2 = changeConfirm?.value || '';
            const problem = passphraseProblem(p1);
            if (problem) {
                if (changeErr) changeErr.textContent = t(problem, { min: MIN_PASSPHRASE_CHARS });
                changePass?.setAttribute?.('aria-invalid', 'true');
                changePass?.focus?.();
                return;
            }
            if (p1 !== p2) {
                if (changeErr) changeErr.textContent = t('applock.passphraseMismatch');
                changeConfirm?.setAttribute?.('aria-invalid', 'true');
                changeConfirm?.focus?.();
                return;
            }
            if (changeBtn) changeBtn.disabled = true;
            changeForm.setAttribute?.('aria-busy', 'true');
            setBusyText('applock-change-busy', t('applock.changingPassphrase'));
            await paintBusy();
            try {
                await appLock.changePassphrase(p1);
                if (changePass) changePass.value = '';
                if (changeConfirm) changeConfirm.value = '';
                showToast(t('applock.passphraseChanged'));
            } catch {
                showToast(t('common.updateFailed'), 'error');
            } finally {
                if (changeBtn) changeBtn.disabled = false;
                changeForm.setAttribute?.('aria-busy', 'false');
                setBusyText('applock-change-busy', '');
            }
        });
    }

    function startActivityWatch() {
        const touch = () => { if (appLock.state().unlocked) appLock.touch(); };
        win.addEventListener?.('pointerdown', touch, { passive: true });
        win.addEventListener?.('keydown', touch, { passive: true });
        win.addEventListener?.('focus', touch, { passive: true });

        doc.addEventListener?.('visibilitychange', () => {
            if (hiddenTimer != null) { clearTimer(hiddenTimer); hiddenTimer = null; }
            const st = appLock.state();
            if (!st.enabled || !st.unlocked) return;
            const ms = appLock.idleMs();
            if (doc.visibilityState === 'hidden') {
                hiddenAt = now();
                if (ms > 0) hiddenTimer = setTimer(() => { if (appLock.state().unlocked) appLock.lock(); }, ms);
            } else if (doc.visibilityState === 'visible') {
                if (ms > 0 && hiddenAt > 0 && now() - hiddenAt >= ms) appLock.lock();
                else appLock.touch();
                hiddenAt = 0;
            }
        });

        appLock.onChange(st => {
            if (st.enabled && !st.unlocked) {
                closeSensitiveDialogs();
                clearCaches();
                setAllSealers(null, { required: true }).catch(() => {});
                showLockScreen();
            }
            renderSettings();
        });
    }

    return {
        requireUnlockAtBoot,
        wireSettings,
        startActivityWatch,
        renderSettings,
        showLockScreen,
        hideLockScreen,
        showSetupScreen,
    };
}
