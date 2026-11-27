// Notification links carry references only. An unbound/legacy link may invite
// review, but must never select a thread belonging to a replacement account.
export async function notificationAccountTag(account) {
    if (!account) return '';
    return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(account)))]
        .map(byte => byte.toString(16).padStart(2, '0')).join('');
}
export function consumeNotificationUrl(location, history) {
    const url = new URL(location.href), encoded = url.searchParams.get('notification'), thread = url.searchParams.get('thread');
    if (!encoded && !thread) return null;
    url.searchParams.delete('notification'); url.searchParams.delete('thread');
    history.replaceState(history.state, '', url.href);
    try { return encoded ? JSON.parse(encoded) : { kind: 'message', thread_id: thread }; }
    catch { return {}; }
}
export function createNotificationNavigation({ getAccount, findConversation, openConversation, review,
    onUnavailable, accountTag = notificationAccountTag, now = Date.now,
    setTimer = setTimeout, clearTimer = clearTimeout, lifetimeMs = 5 * 60 * 1000 }) {
    let epoch = 0, timer = null;
    const seen = new Set();
    function cancel() { epoch++; if (timer !== null) clearTimer(timer); timer = null; }
    function receive(raw) {
        if (!raw || typeof raw !== 'object') return;
        if (raw.id && seen.has(raw.id)) return;
        if (raw.id) { seen.add(raw.id); if (seen.size > 128) seen.delete(seen.values().next().value); }
        cancel(); const stamp = epoch, received = now();
        const intent = { ...raw }, created = Number(intent.created_at);
        if (!/^[a-f0-9]{64}$/.test(intent.recipient_tag || '')) { review('legacy'); return; }
        if (!Number.isFinite(created) || created > received + 60000 || received - created >= lifetimeMs) { onUnavailable('expired'); return; }
        let boundAccount = null;
        async function attempt() {
            timer = null;
            if (stamp !== epoch) return;
            if (now() - created >= lifetimeMs) { onUnavailable('expired'); return; }
            const account = getAccount();
            if (account) {
                if (boundAccount && account !== boundAccount) { onUnavailable('account'); return; }
                const tag = await accountTag(account);
                if (stamp !== epoch) return;
                if (getAccount() !== account) { onUnavailable('account'); return; }
                if (now() - created >= lifetimeMs) { onUnavailable('expired'); return; }
                if (tag !== intent.recipient_tag) { onUnavailable('account'); return; }
                boundAccount = account;
                if (typeof intent.thread_id !== 'string' || !intent.thread_id || intent.thread_id.length > 4096) { review(intent.kind); return; }
                const target = findConversation(intent.thread_id);
                if (target) {
                    const valid = typeof target.id === 'string' && target.id.length > 0 && target.id.length <= 4096
                        && ['dm', 'local_dm', 'room', 'local_room'].includes(target.type)
                        && (target.id === intent.thread_id || target.peer_reference === intent.thread_id && ['dm', 'local_dm'].includes(target.type));
                    if (!valid) { onUnavailable('unavailable'); return; }
                    const opened = openConversation(target);
                    if (opened === false && stamp === epoch && getAccount() === account) onUnavailable('unavailable');
                    return;
                }
            }
            if (stamp === epoch) timer = setTimer(() => { attempt().catch(() => { if (stamp === epoch) onUnavailable('unavailable'); }); }, 500);
        }
        attempt().catch(() => { if (stamp === epoch) onUnavailable('unavailable'); });
    }
    return { receive, cancel };
}
