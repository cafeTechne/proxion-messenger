// The boot gate: translations, dialog handling, the sealed localStorage and the
// App Lock screen, with nothing else of the app loaded. boot.js starts it and
// loads main.js in the background; main.js waits on `opened` before it reads
// any stored value.
//
// The lock UI calls back into main.js (sealing the other stores, clearing its
// caches, toasts) only after the gate has opened and main has bound those
// hooks; until then such a call waits for the binding.
import { initI18n, applyStaticI18n, t } from './i18n.js';
import { installFocusTrap } from './focus-trap.js';
import { showConfirm, installDialogDismiss } from './dialogs.js';
import { appStorage } from './sealed-local.js';
import { resetAccountDbNames } from './sealed-store.js';
import { createAppLock, wipeThisDevice } from './applock.js';
import { createAppLockUi } from './applock-ui.js';
import { takeClaimFragment } from './ownerclaim.js';

let gate = null;
let hooks = null;
let bindHooks;
const hooksBound = new Promise(resolve => { bindHooks = resolve; });
const hook = name => (...args) => (hooks ? hooks[name](...args) : hooksBound.then(h => h[name](...args)));

/** main.js hands over the store callbacks the lock UI needs once the app is up. */
export function bindAppLockHooks(next) {
    if (hooks) return;
    hooks = next;
    bindHooks(next);
}

/**
 * Starts the gate once. `opened` resolves to `{ appLock, appLockUi }` when the
 * lock is open and the sealed localStorage has its sealer; `shown` when the
 * lock or setup screen is on screen. `claimCode` is the owner claim code
 * taken from the address.
 */
export function appLockGate(options = {}) {
    if (gate) return gate;
    const { doc = document, win = window } = options;
    // A public gateway's one-time claim link (#claim=CODE) leaves the address
    // bar before anything else runs; ownerclaim.js presents it after sign-in.
    const claimCode = takeClaimFragment(win.location, win.history);
    let markShown;
    const opened = (async () => {
        // Load the active locale before any translated UI paints, then apply the
        // static index.html translations (the English text stays in the markup as
        // per-key fallback, so a fetch failure renders unchanged).
        await initI18n();
        applyStaticI18n(doc);
        // Modal a11y: focus-restore and Tab-trap for every dialog, the lock screens first.
        installFocusTrap();
        // Overlay click and header close button for data-dismissable dialogs.
        installDialogDismiss();
        // App Lock opens before anything reads stored values: they live in the
        // sealed localStorage, opened by this gate. The other stores get the
        // sealer later, from main.js calling requireUnlockAtBoot().
        appStorage.activate();
        win.proxionAppStorage = appStorage;   // for smokes: reads what the app stored
        const appLock = createAppLock({ wipeDevice: () => { appStorage.reset(); resetAccountDbNames(); return wipeThisDevice(); } });
        const appLockUi = createAppLockUi({
            appLock,
            setAllSealers: hook('setAllSealers'),
            sealLeftovers: hook('sealLeftovers'),
            // The lock screen stays up (busy) until main.js has loaded, so the
            // app under it is wired up by the time it shows.
            openStorage: async sealer => { await appStorage.setSealer(sealer); await hooksBound; },
            clearCaches: hook('clearCaches'),
            closeSensitiveDialogs: hook('closeSensitiveDialogs'),
            showConfirm,
            showToast: hook('showToast'),
            t,
            doc,
            win,
        });
        // The lock or setup screen is up (and focused) when this call returns.
        const unlocked = appLockUi.requireUnlockAtBoot({ openOnly: true });
        markShown();
        await unlocked;
        return { appLock, appLockUi };
    })();
    // Settles once the lock screen is up, or the gate failed before showing it.
    const shown = new Promise(resolve => { markShown = resolve; opened.catch(resolve); });
    gate = { opened, shown, claimCode };
    return gate;
}
