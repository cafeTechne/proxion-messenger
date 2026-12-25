// install-prompt.js: state for the Settings "Install app" row.
//
// Chromium fires `beforeinstallprompt` once per page load, often before Settings
// is opened, so the controller is created at startup and keeps the event. Nothing
// is shown on launch: the row lives in Settings only. iOS Safari has no install
// event, so there the row shows the Share, Add to Home Screen steps instead.

export function isIos(nav = globalThis.navigator) {
    if (!nav) return false;
    if (/iPad|iPhone|iPod/.test(nav.userAgent || '')) return true;
    // iPadOS reports a Mac user agent; touch support tells them apart.
    return nav.platform === 'MacIntel' && (nav.maxTouchPoints || 0) > 1;
}

export function isStandalone(win = globalThis.window, nav = globalThis.navigator) {
    if (nav && nav.standalone === true) return true;
    try { return !!win?.matchMedia?.('(display-mode: standalone)')?.matches; } catch { return false; }
}

// iOS Safari, running in a tab (not from the Home Screen). Other iOS browsers
// do not expose navigator.standalone, so they do not match.
export function isIosSafariTab(win = globalThis.window, nav = globalThis.navigator) {
    return isIos(nav) && nav.standalone === false && !isStandalone(win, nav);
}

// 'installed' | 'prompt' (install button) | 'ios-hint' | 'none'
export function installState({ win = globalThis.window, nav = globalThis.navigator, deferred = null } = {}) {
    if (isStandalone(win, nav)) return 'installed';
    if (deferred) return 'prompt';
    if (isIosSafariTab(win, nav)) return 'ios-hint';
    return 'none';
}

export function createInstallController({ win = globalThis.window, nav = globalThis.navigator } = {}) {
    let deferred = null;
    const listeners = new Set();
    const notify = () => { for (const fn of listeners) { try { fn(); } catch { /* listener errors stay local */ } } };
    win?.addEventListener?.('beforeinstallprompt', (e) => {
        e.preventDefault();
        deferred = e;
        notify();
    });
    win?.addEventListener?.('appinstalled', () => { deferred = null; notify(); });
    return {
        state: () => installState({ win, nav, deferred }),
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        async install() {
            const ev = deferred;
            if (!ev || typeof ev.prompt !== 'function') return null;
            deferred = null; // the event can be used once
            let outcome = null;
            try {
                await ev.prompt();
                outcome = (await ev.userChoice)?.outcome ?? null;
            } catch { outcome = null; }
            notify();
            return outcome;
        },
    };
}

// Show the row matching the state. Elements are looked up by id in `doc`.
export function renderInstallRow(doc, state) {
    const row = doc.getElementById('settings-install-row');
    if (!row) return;
    const btn = doc.getElementById('settings-install-btn');
    const ios = doc.getElementById('settings-install-ios');
    if (btn) btn.hidden = state !== 'prompt';
    if (ios) ios.hidden = state !== 'ios-hint';
    row.hidden = state !== 'prompt' && state !== 'ios-hint';
}

export function initInstallRow(doc, controller) {
    const render = () => renderInstallRow(doc, controller.state());
    doc.getElementById('settings-install-btn')?.addEventListener('click', () => { controller.install(); });
    controller.subscribe(render);
    render();
    return render;
}
