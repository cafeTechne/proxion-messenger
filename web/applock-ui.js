// App lock UI, boot gate, settings panel, and idle/visibility relock controller (R618).

export function createAppLockUi({
    appLock,
    setAllSealers,
    resealAll,
    clearCaches = () => {},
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
    let retryTimer = null;
    let hiddenTimer = null;
    let hiddenAt = 0;
    let bootResolve = null;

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
        const hasDevice = st.methods.some(m => m.kind === 'prf');
        const devBtn = el('app-lock-device-btn');
        const passInput = el('app-lock-passphrase');
        const errEl = el('app-lock-error');
        if (devBtn) devBtn.hidden = !hasDevice;
        if (passInput) passInput.value = '';
        if (errEl) errEl.textContent = '';
        screen.style.display = 'flex';
        updateRetryUi();
        if (hasDevice && devBtn) devBtn.focus();
        else passInput?.focus();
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
        await setAllSealers(appLock.sealer(), { required: true });
        hideLockScreen();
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
            const ok = await appLock.unlockPassphrase(pass);
            if (ok) {
                await completeUnlock();
            } else if (!updateRetryUi() && errEl) {
                errEl.textContent = t('applock.wrongPassphrase');
                passInput?.select?.();
                passInput?.focus();
            }
        });

        devBtn?.addEventListener('click', async () => {
            const ok = await appLock.unlockDevice();
            if (ok) {
                await completeUnlock();
            } else if (errEl) {
                errEl.textContent = t('applock.deviceFailed');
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
                danger: true,
            });
        });
    }

    async function requireUnlockAtBoot() {
        wireLockScreen();
        const st = appLock.state();
        if (!st.enabled) {
            await setAllSealers(null, { required: false });
            return true;
        }
        await setAllSealers(null, { required: true });
        if (st.unlocked) {
            await completeUnlock();
            return true;
        }
        showLockScreen();
        return new Promise(resolve => { bootResolve = resolve; });
    }

    function renderSettings() {
        const offPanel = el('applock-enable-form');
        const onPanel = el('applock-on-panel');
        if (!offPanel || !onPanel) return;
        const st = appLock.state();
        offPanel.hidden = st.enabled;
        onPanel.hidden = !st.enabled;
        if (!st.enabled) return;

        const idleSelect = el('applock-idle-select');
        if (idleSelect) idleSelect.value = String(appLock.idleMs());

        const slotsEl = el('applock-device-slots');
        if (slotsEl) {
            const prfSlots = st.methods.filter(m => m.kind === 'prf');
            slotsEl.replaceChildren();
            for (const slot of prfSlots) {
                const row = doc.createElement('div');
                row.className = 'settings-actions';
                const label = doc.createElement('span');
                label.textContent = t('applock.deviceSlotLabel');
                const rm = doc.createElement('button');
                rm.type = 'button';
                rm.className = 'btn btn--ghost btn--danger-text';
                rm.dataset.applockRemoveSlot = slot.id;
                rm.textContent = t('applock.removeSlot');
                rm.addEventListener('click', () => {
                    try { appLock.removeMethod(slot.id); renderSettings(); }
                    catch { showToast(t('common.updateFailed'), 'error'); }
                });
                row.appendChild(label);
                row.appendChild(rm);
                slotsEl.appendChild(row);
            }
        }
    }

    function wireSettings() {
        renderSettings();

        const enableForm = el('applock-enable-form');
        const enableErr = el('applock-enable-error');
        enableForm?.addEventListener('submit', async e => {
            e.preventDefault();
            if (enableErr) enableErr.textContent = '';
            const p1 = el('applock-enable-passphrase')?.value || '';
            const p2 = el('applock-enable-confirm')?.value || '';
            if (!p1) { if (enableErr) enableErr.textContent = t('applock.passphraseRequired'); return; }
            if (p1 !== p2) { if (enableErr) enableErr.textContent = t('applock.passphraseMismatch'); return; }
            try {
                await appLock.enable(p1);
                await resealAll(null, appLock.sealer());
                await setAllSealers(appLock.sealer(), { required: true });
                if (el('applock-enable-passphrase')) el('applock-enable-passphrase').value = '';
                if (el('applock-enable-confirm')) el('applock-enable-confirm').value = '';
                renderSettings();
                showToast(t('applock.enabled'));
            } catch {
                try {
                    if (appLock.state().enabled && appLock.sealer()) {
                        await resealAll(appLock.sealer(), null).catch(() => {});
                        appLock.disable();
                    }
                    await setAllSealers(null, { required: false });
                } catch { /* best-effort rollback */ }
                showToast(t('common.updateFailed'), 'error');
            }
        });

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

        const changeForm = el('applock-change-form');
        const changeErr = el('applock-change-error');
        changeForm?.addEventListener('submit', async e => {
            e.preventDefault();
            if (changeErr) changeErr.textContent = '';
            const p1 = el('applock-change-passphrase')?.value || '';
            const p2 = el('applock-change-confirm')?.value || '';
            if (!p1) { if (changeErr) changeErr.textContent = t('applock.passphraseRequired'); return; }
            if (p1 !== p2) { if (changeErr) changeErr.textContent = t('applock.passphraseMismatch'); return; }
            try {
                await appLock.changePassphrase(p1);
                if (el('applock-change-passphrase')) el('applock-change-passphrase').value = '';
                if (el('applock-change-confirm')) el('applock-change-confirm').value = '';
                showToast(t('applock.passphraseChanged'));
            } catch {
                showToast(t('common.updateFailed'), 'error');
            }
        });

        el('applock-disable-btn')?.addEventListener('click', () => {
            showConfirm(t('applock.disableBody'), async () => {
                try {
                    await resealAll(appLock.sealer(), null);
                    await setAllSealers(null, { required: false });
                    appLock.disable();
                    renderSettings();
                    showToast(t('applock.disabled'));
                } catch {
                    showToast(t('common.updateFailed'), 'error');
                }
            }, null, {
                title: t('applock.disableTitle'),
                confirmLabel: t('applock.disableBtn'),
                danger: true,
            });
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
    };
}
