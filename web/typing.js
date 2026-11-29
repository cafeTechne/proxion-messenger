// Typing indicators — incoming "X is typing..." display + outgoing throttled
// "typing" command on keystroke. All state (who's typing, the outgoing
// throttle) is cluster-owned and lives in `state`.
//
// createTyping({ getSocket, getActiveView, resolveName, getScope = () => '' }): getters return the
// reassignable host socket / activeView; resolveName(webid) returns a display
// name or a falsy value. Call attach(inputEl) once the message input exists;
// it wires the keystroke listener and starts the staleness sweep interval.

import { t } from './i18n.js';

// Short readable fallback for an unnamed sender. Every did:key starts with the
// same "did:key:z6Mk" prefix, so the tail is the only distinguishing part.
export function shortWebId(webid) {
    const id = String(webid || "");
    if (!id) return "?";
    if (/^https?:\/\//i.test(id)) {
        try { return new URL(id).hostname || id.slice(0, 24); } catch { return id.slice(0, 24); }
    }
    return id.length > 8 ? "…" + id.slice(-6) : id;
}

// "Alice is typing…" / "Alice and Bob are typing…" / "Several people are typing…"
export function typingText(webids, resolveName) {
    const names = webids.map((w) => (resolveName && resolveName(w)) || shortWebId(w));
    if (names.length === 0) return "";
    if (names.length === 1) return t("typing.one", { name: names[0] });
    if (names.length === 2) return t("typing.two", { a: names[0], b: names[1] });
    return t("typing.several");
}

export function createTyping({ getSocket, getActiveView, resolveName, getScope = () => '' }) {
    const state = {
        typingUsers: {},      // webid -> timestamp of last "typing" event
        typingViewId: null,   // the view typingUsers belongs to
        typingThrottled: false,
    };

    let context = null, input = null, sweep = null, throttleTimer = null;
    function reset() {
        context = null; state.typingUsers = {}; state.typingViewId = null; state.typingThrottled = false;
        if (throttleTimer !== null) { clearTimeout(throttleTimer); throttleTimer = null; }
        const el = document.getElementById('typing-indicator');
        if (el && el.innerText !== '') el.innerText = '';
    }
    function synchronize() {
        const scope = getScope(), socket = getSocket(), view = getActiveView();
        if (!context || context.scope !== scope || context.socket !== socket || context.id !== view?.id || context.type !== view?.type) {
            reset(); context = { scope, socket, id: view?.id, type: view?.type };
        }
    }
    function handleTyping(event) {
        synchronize();
        if (typeof event.from_webid !== 'string' || !event.from_webid) return;
        const activeView = getActiveView();
        const dm = ['dm', 'local_dm'].includes(activeView?.type);
        const id = dm ? event.cert_id : event.room_id;
        if (!activeView || activeView.id !== id) return;
        if (state.typingViewId !== id) { state.typingUsers = {}; state.typingViewId = id; }
        state.typingUsers[event.from_webid] = Date.now();
        updateTypingDisplay();
    }

    function updateTypingDisplay() {
        synchronize();
        // Typists belong to one view: switching rooms must not carry the
        // previous room's "X is typing" over for the rest of its 4 s.
        if (state.typingViewId !== (getActiveView()?.id ?? null)) {
            state.typingUsers = {};
            state.typingViewId = null;
        }
        const now = Date.now();
        for (const uid of Object.keys(state.typingUsers)) {
            if (now - state.typingUsers[uid] >= 4000) delete state.typingUsers[uid];
        }
        const activeTyping = Object.keys(state.typingUsers);
        const el = document.getElementById("typing-indicator");
        if (!el) return;
        // Only touch the aria-live region when the text actually changes: the
        // 1s sweep would otherwise re-announce it every second.
        const text = typingText(activeTyping, resolveName);
        if (el.innerText !== text) el.innerText = text;
    }

    function outgoing() {
        synchronize();
        const socket = getSocket(), view = getActiveView();
        if (!socket || socket.readyState !== 1 || !view || state.typingThrottled) return;
        const payload = { cmd: 'typing',
            ...(view.type === 'dm' || view.type === 'local_dm' ? { cert_id: view.id } : { room_id: view.id }) };
        try { if (socket.send(JSON.stringify(payload)) === false) return; }
        catch { return; } // A ready socket can close between the check and send.
        state.typingThrottled = true;
        throttleTimer = setTimeout(() => { state.typingThrottled = false; throttleTimer = null; }, 3000);
    }
    function dispose() {
        input?.removeEventListener?.('input', outgoing); input = null;
        if (sweep !== null) { clearInterval(sweep); sweep = null; }
        reset();
    }
    function attach(inputEl) {
        if (input === inputEl && sweep !== null) return;
        dispose(); input = inputEl;
        sweep = setInterval(updateTypingDisplay, 1000);
        input?.addEventListener('input', outgoing);
    }

    return { handleTyping, updateTypingDisplay, attach, reset, dispose, state };
}
