// "Keys were restored on another device" (docs/KEY_BACKUP.md, restore rule 6),
// or "replaced" when the published key at that higher epoch is another one.
//
// When the account's x25519-pub.json has a higher epoch than this browser
// holds, the keys were restored (same key) or replaced (another key) elsewhere. This browser
// then stops publishing key documents (e2e.js mayPublishKeys) and shows a
// persistent banner until the user dismisses it for this browser session (a
// later restore, at a higher epoch, shows it again). The published epoch is read again when the app comes back to the foreground and
// every 15 minutes while it is visible: one GET, no writes.
//
// Host pieces are injected: `getStatus()` (e2e.js keyEpochStatus), `refresh()`
// (refreshKeyEpochStatus), `subscribe(fn)` (onKeyEpochStatus), `openSettings()`
// and `session` (sessionStorage; it keeps only the dismissed epoch, no account).

import { t } from './i18n.js';

export const RECHECK_MS = 15 * 60 * 1000;
// Focus and visibility events often come in pairs; one read covers both.
export const MIN_GAP_MS = 30 * 1000;
const DISMISS_KEY = 'proxion_key_clone_dismissed';
const ID = { banner: 'key-clone-banner', settings: 'key-clone-settings', dismiss: 'key-clone-dismiss', title: 'key-clone-title', body: 'key-clone-body' };
const TEXT = { restored: ['keyClone.title', 'keyClone.body'], replaced: ['keyClone.replacedTitle', 'keyClone.replacedBody'] };

export function createKeyCloneNotice({ doc = globalThis.document, win = globalThis.window, getStatus, refresh, subscribe = () => () => {},
    openSettings = () => {}, session = globalThis.sessionStorage, now = () => Date.now(),
    setTimer = (fn, ms) => setInterval(fn, ms), clearTimer = (id) => clearInterval(id) }) {
    const $ = (id) => doc?.getElementById?.(id) || null;
    let dismissedHere = null;   // the epoch dismissed, also when session storage is unavailable
    let lastRead = -Infinity, timer = null, unsubscribe = null, reading = null;

    function dismissed(status) {
        const epoch = String(status?.published);
        if (dismissedHere === epoch) return true;
        try { return session?.getItem(DISMISS_KEY) === epoch; } catch { return false; }
    }
    function sync(status = getStatus()) {
        const show = !!status?.ahead && !dismissed(status);
        if (show) {
            const keys = TEXT[status.replaced ? 'replaced' : 'restored'];
            [ID.title, ID.body].forEach((id, i) => {
                const el = $(id);
                if (el && el.getAttribute?.('data-i18n') !== keys[i]) { el.setAttribute('data-i18n', keys[i]); el.textContent = t(keys[i]); }
            });
        }
        const banner = $(ID.banner);
        if (banner && banner.classList.contains('visible') !== show) banner.classList.toggle('visible', show);
        return show;
    }
    function dismiss() {
        dismissedHere = String(getStatus()?.published);
        try { session?.setItem(DISMISS_KEY, dismissedHere); } catch { /* remembered in memory */ }
        sync();
    }
    /** Reads the published epoch again unless it was read moments ago. */
    function check({ force = false } = {}) {
        if (reading) return reading;
        if (!force && now() - lastRead < MIN_GAP_MS) return Promise.resolve(sync());
        lastRead = now();
        reading = Promise.resolve().then(() => refresh()).then(sync, () => sync()).finally(() => { reading = null; });
        return reading;
    }
    const visible = () => !doc || doc.visibilityState === undefined || doc.visibilityState === 'visible';
    const onVisibility = () => { if (visible()) check(); };
    const onFocus = () => check();
    const onTick = () => { if (visible()) check(); };

    function start() {
        if (unsubscribe) return;
        unsubscribe = subscribe((status) => sync(status));
        $(ID.settings)?.addEventListener('click', openSettings);
        $(ID.dismiss)?.addEventListener('click', dismiss);
        doc?.addEventListener?.('visibilitychange', onVisibility);
        win?.addEventListener?.('focus', onFocus);
        timer = setTimer(onTick, RECHECK_MS);
        sync();
    }
    function stop() {
        if (!unsubscribe) return;
        unsubscribe(); unsubscribe = null;
        $(ID.settings)?.removeEventListener('click', openSettings);
        $(ID.dismiss)?.removeEventListener('click', dismiss);
        doc?.removeEventListener?.('visibilitychange', onVisibility);
        win?.removeEventListener?.('focus', onFocus);
        if (timer !== null) clearTimer(timer);
        timer = null;
    }

    return { start, stop, check, sync, dismiss, isShown: () => !!$(ID.banner)?.classList.contains('visible') };
}
