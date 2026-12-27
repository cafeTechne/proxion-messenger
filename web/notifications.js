// notifications.js — toasts, desktop/OS notifications, and the notification sound.
//
// A factory so the sound + OS-notification gate can read the host's live
// `soundEnabled` setting through getSoundEnabled() rather than capturing a stale
// snapshot. The returned object is destructured into same-named bindings in
// main.js, so existing call sites (showToast(...), playNotificationSound(), ...)
// keep working unchanged.
import { announce } from './a11y.js';
import { t } from './i18n.js';
import { icon } from './icons.js';
import { notificationPromptGate } from './push.js';

export function createNotifications({ getSoundEnabled, getDesktopNotifEnabled, navigateToThread, getScope = () => '' }) {
    // Desktop notifications default to enabled if the host doesn't inject a
    // getter (keeps older call sites / tests working). They are INDEPENDENT of
    // the sound chime — muting sound must not silence visible notifications.
    const desktopOn = () => (typeof getDesktopNotifEnabled === "function" ? getDesktopNotifEnabled() : true);

    // --------------- Toast ---------------
    // At most MAX_TOASTS are visible (the oldest drops first) so a burst never
    // walls off the composer or a dialog. A repeat of a toast that is still on
    // screen bumps a "x2" counter on it instead of stacking a copy.
    const MAX_TOASTS = 3;
    const osNotifications = new Set(), audioContexts = new Set();
    const _toasts = [];   // live entries, oldest first

    function _kindOf(type) {
        return type === "error" || type === "success" || type === "warning" ? type : "info";
    }

    const anchorIds = ['reply-bar', 'voice-recording-bar', 'message-form'];
    function positionToasts() {
        const container = document.getElementById('toast-container');
        if (!container) return;
        // Include reply, recording and media-draft panels so a failure toast
        // cannot cover Retry or cleanup. Measure the topmost visible
        // part rather than trusting the CSS fallback offset. With no
        // conversation open the composer is hidden and the CSS offset holds.
        const tops = anchorIds
            .map(id => document.getElementById(id)?.getBoundingClientRect?.())
            .filter(r => r && r.height > 0)
            .map(r => r.top);
        if (tops.length && typeof window !== "undefined" && window.innerHeight) {
            container.style.bottom = `${Math.round(window.innerHeight - Math.min(...tops) + 8)}px`;
        } else {
            container.style.bottom = "";
        }
    }
    if (typeof ResizeObserver === 'function') {
        const observer = new ResizeObserver(() => { if (_toasts.length) positionToasts(); });
        for (const id of anchorIds) {
            const element = document.getElementById(id);
            if (element) observer.observe(element);
        }
    }
    if (typeof window !== 'undefined') window.addEventListener?.('resize', () => { if (_toasts.length) positionToasts(); });

    // showToast(message, type?, { action?: { label, onClick } })
    function showToast(message, type, opts = {}) {
        const container = document.getElementById("toast-container");
        if (!container) return;
        const text = String(message ?? "");
        const kind = _kindOf(type);
        const action = opts && opts.action && opts.action.label ? opts.action : null;
        // Screen readers: the toast is a visual popup, so mirror it to a live
        // region (assertive for errors so they interrupt, polite otherwise).
        announce(text, kind === "error");
        positionToasts();

        const scope = getScope();
        const dup = _toasts.find(e => e.text === text && e.kind === kind && e.scope === scope
            && e.action?.label === action?.label && e.action?.onClick === action?.onClick);
        if (dup) {
            dup.count++;
            dup.countEl.textContent = t('toast.count', { count: dup.count });
            dup.countEl.hidden = false;
            dup.rearm();
            return;
        }
        while (_toasts.length >= MAX_TOASTS) _toasts[0].remove(true);

        const el = document.createElement("div");
        el.className = `toast toast--${kind}`;
        const msgEl = document.createElement("span");
        msgEl.className = "toast__msg";
        msgEl.textContent = text;
        el.appendChild(msgEl);
        const countEl = document.createElement("span");
        countEl.className = "toast__count";
        countEl.hidden = true;
        el.appendChild(countEl);
        if (action) {
            const actBtn = document.createElement("button");
            actBtn.type = "button";
            actBtn.className = "toast__action";
            actBtn.textContent = action.label;
            actBtn.addEventListener("click", (e) => {
                e.stopPropagation?.();
                if (entry.removed || scope !== getScope()) return;
                try {
                    const result = action.onClick?.();
                    Promise.resolve(result).catch(() => { if (scope === getScope()) showToast(t('common.updateFailed'), 'error'); });
                } catch { if (scope === getScope()) showToast(t('common.updateFailed'), 'error'); }
                finally { entry.remove(); }
            });
            el.appendChild(actBtn);
        }
        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        closeBtn.className = "toast__close";
        closeBtn.setAttribute("aria-label", t('toast.dismiss'));
        closeBtn.title = t('toast.dismiss');
        closeBtn.innerHTML = icon('x-mark', { size: 14 });
        closeBtn.addEventListener("click", (e) => { e.stopPropagation?.(); entry.remove(); });
        el.appendChild(closeBtn);
        container.appendChild(el);

        let hideTimer = null, hovered = false, focused = false;
        // Errors and warnings linger longer (they may need reading or acting on),
        // and one that offers an action stays until the user deals with it.
        // Hovering or focusing pauses the countdown so a toast never vanishes
        // mid-read, and clicking the body still dismisses it.
        const sticky = (kind === "error" || kind === "warning") && !!action;
        const dwell = (kind === "error" || kind === "warning") ? 8000 : 3500;
        const disarm = () => { if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; } };
        const arm = () => { disarm(); if (!sticky && !hovered && !focused && !entry.removed) hideTimer = setTimeout(() => entry.remove(), dwell); };
        const entry = {
            el, text, kind, scope, action, count: 1, countEl, removed: false,
            rearm: arm,
            remove(immediate = false) {
                if (entry.removed) return;
                entry.removed = true;
                el.inert = true;
                el.setAttribute('aria-hidden', 'true');
                disarm();
                const i = _toasts.indexOf(entry);
                if (i >= 0) _toasts.splice(i, 1);
                if (immediate) { el.remove(); return; }
                el.classList.add("toast--leaving");
                setTimeout(() => el.remove(), 300);
            },
        };
        _toasts.push(entry);
        el.addEventListener("mouseenter", () => { hovered = true; disarm(); });
        el.addEventListener("mouseleave", () => { hovered = false; arm(); });
        el.addEventListener("focusin", () => { focused = true; disarm(); });
        el.addEventListener("focusout", e => { if (e.relatedTarget && el.contains?.(e.relatedTarget)) return; focused = false; arm(); });
        el.addEventListener("click", () => entry.remove());
        arm();
    }

    function playNotificationSound() {
        if (!getSoundEnabled()) return;
        let created = null;
        try {
            const audioCtx = created = new (window.AudioContext || window.webkitAudioContext)();
            audioContexts.add(audioCtx);
            const close = () => {
                if (!audioContexts.delete(audioCtx)) return;
                try { Promise.resolve(audioCtx.close?.()).catch(() => {}); } catch { /* unavailable */ }
            };
            if (audioCtx.state === 'suspended') Promise.resolve(audioCtx.resume()).catch(close);
            const oscillator = audioCtx.createOscillator();
            const gainNode = audioCtx.createGain();

            oscillator.onended = close;
            oscillator.type = 'sine';
            oscillator.frequency.setValueAtTime(880, audioCtx.currentTime);
            oscillator.frequency.exponentialRampToValueAtTime(440, audioCtx.currentTime + 0.15);

            gainNode.gain.setValueAtTime(0.05, audioCtx.currentTime);
            gainNode.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.15);

            oscillator.connect(gainNode);
            gainNode.connect(audioCtx.destination);

            oscillator.start();
            oscillator.stop(audioCtx.currentTime + 0.2);
        } catch (e) {
            if (created && audioContexts.delete(created)) { try { Promise.resolve(created.close?.()).catch(() => {}); } catch { /* unavailable */ } }
            console.warn("Audio Context failed", e);
        }
    }

    // ── Push notifications ──
    // Call only in context (a user gesture that shows why notifications help),
    // never on load: browsers quiet or auto-block prompts nobody asked for.
    // Resolves to the permission state ("unsupported" without the API).
    // On iOS/iPadOS only the installed Home Screen app can receive web push, so
    // a tab never prompts and resolves to "needs-install".
    async function requestNotifPermission() {
        const gate = notificationPromptGate();
        if (gate === "needs-install" || gate === "unsupported") return gate;
        if (Notification.permission !== "default") return Notification.permission;
        if (gate === "needs-gesture") return Notification.permission;
        try {
            return (await Notification.requestPermission()) || Notification.permission;
        } catch {
            return Notification.permission;
        }
    }

    function showOsNotification(title, body, threadId) {
        const safeTitle = String(title || "").slice(0, 80);
        const safeBody = String(body || "").slice(0, 80);
        if (!desktopOn()) return;
        if (window.__TAURI__?.core?.invoke) {
            try { Promise.resolve(window.__TAURI__.core.invoke("show_notification", { title: safeTitle, body: safeBody })).catch(() => {}); } catch { /* unavailable bridge */ }
            return;
        }
        if (!("Notification" in window)) return;
        if (Notification.permission !== "granted") return;
        if (document.hasFocus()) return;
        const scope = getScope();
        let n;
        try { n = new Notification(safeTitle, { body: safeBody, tag: threadId }); }
        catch { return; } // Some browsers expose Notification but require SW delivery.
        let timer = null, closed = false;
        const close = () => {
            if (closed) return; closed = true; clearTimeout(timer);
            osNotifications.delete(close); n.onclick = null; n.onclose = null;
            try { n.close(); } catch { /* already closed */ }
        };
        osNotifications.add(close);
        n.onclose = close;
        n.onclick = () => {
            try {
                if (closed || scope !== getScope()) return;
                window.focus();
                if (threadId && typeof navigateToThread === 'function') navigateToThread(threadId);
            } finally { close(); }
        };
        timer = setTimeout(close, 6000);
    }
    function reset() {
        for (const entry of [..._toasts]) entry.remove(true);
        for (const close of [...osNotifications]) close();
        for (const ctx of [...audioContexts]) {
            audioContexts.delete(ctx);
            try { Promise.resolve(ctx.close?.()).catch(() => {}); } catch { /* unavailable */ }
        }
    }

    return { reset, showToast, playNotificationSound, requestNotifPermission, showOsNotification };
}
