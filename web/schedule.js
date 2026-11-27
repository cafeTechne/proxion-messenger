// A scheduled message stays in the composer until the gateway acknowledges it.
// A late reply must never clear text typed since submitting or in another chat.
export function createScheduledComposer({
    send, getDraft, getThreadId, clearDraft, getScope = () => '', getSocket = () => null, onPending = () => {},
    onFailure = () => {}, onConfirmed = () => {},
    timeoutMs = 15000, setTimer = setTimeout, clearTimer = clearTimeout,
}) {
    let pending = null;
    let serial = 0;
    const instance = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;

    function finish() {
        const current = pending;
        if (!current) return null;
        pending = null;
        if (current.timer != null) clearTimer(current.timer);
        onPending(false);
        return current;
    }

    function submit(command) {
        if (pending && (pending.scope !== getScope() || pending.socket !== getSocket())) finish();
        if (pending) return false;
        const request = { ...command, request_id: `${instance}-${++serial}` };
        const current = { ...request, scope: getScope(), socket: getSocket(), draft: getDraft(), timer: null };
        pending = current;
        onPending(true);
        current.timer = setTimer(() => {
            if (pending === current) { finish(); if (current.scope === getScope() && current.socket === getSocket()) onFailure('unconfirmed'); }
        }, timeoutMs);
        try {
            if (send(request) === false) {
                if (pending === current) { finish(); onFailure('offline'); }
                return false;
            }
        } catch {
            if (pending === current) { finish(); onFailure('offline'); }
            return false;
        }
        return true;
    }

    function handleEvent(event) {
        if (pending && (pending.scope !== getScope() || pending.socket !== getSocket())) finish();
        if (!pending || !event || event.request_id !== pending.request_id) return false;
        if (event.type === 'error') {
            if (event.cmd !== 'schedule_message' && event.code !== 'E_SCHEDULE_E2E') return false;
            if (event.thread_id && event.thread_id !== pending.thread_id) return false;
            finish();
            // The caller renders the gateway's error; the draft remains intact.
            return true;
        }
        if (!['message_scheduled', 'scheduled_created'].includes(event.type)) return false;
        if (event.thread_id !== pending.thread_id || event.send_at !== pending.send_at) return false;
        const current = finish();
        if (getThreadId() === current.thread_id && getDraft() === current.draft) clearDraft();
        onConfirmed(current);
        return true;
    }

    return { submit, handleEvent, reset: finish, isPending: () => !!pending };
}
