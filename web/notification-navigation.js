// Notification links carry references only. An unbound/legacy link may invite
// review, but must never select a thread belonging to a replacement account.
export async function notificationAccountTag(account) {
    if (!account) return '';
    return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(account)))]
        .map(byte => byte.toString(16).padStart(2, '0')).join('');
}
export function consumeNotificationUrl(location, history) {
    let url;
    try { url = new URL(location.href); } catch { return null; }
    const encoded = url.searchParams.get('notification'), thread = url.searchParams.get('thread');
    if (!encoded && !thread) return null;
    url.searchParams.delete('notification'); url.searchParams.delete('thread');
    try { history?.replaceState(history.state, '', url.href); } catch { /* still handle this intent */ }
    try { return encoded ? JSON.parse(encoded) : { kind: 'message', thread_id: thread }; }
    catch { return {}; }
}
export function createNotificationNavigation({ getAccount, findConversation, openConversation, review,
    onUnavailable, accountTag = notificationAccountTag, now = Date.now,
    setTimer = setTimeout, clearTimer = clearTimeout, lifetimeMs = 5 * 60 * 1000 }) {
    let epoch = 0, timer = null, pendingId = null;
    const seen = new Set();
    function cancel() { if (pendingId) seen.delete(pendingId); pendingId = null; epoch++; if (timer !== null) clearTimer(timer); timer = null; }
    function receive(raw) {
        if (!raw || typeof raw !== 'object') return;
        if (raw.id && seen.has(raw.id)) return;
        if (raw.id) { seen.add(raw.id); if (seen.size > 128) seen.delete(seen.values().next().value); }
        cancel(); pendingId = raw.id || null;
        const stamp = epoch, received = now();
        function unavailable(reason) {
            if (stamp !== epoch) return;
            if (pendingId) seen.delete(pendingId);
            pendingId = null; onUnavailable(reason);
        }
        function reviewed(kind) { pendingId = null; review(kind); }
        const intent = { ...raw }, created = Number(intent.created_at);
        if (!/^[a-f0-9]{64}$/.test(intent.recipient_tag || '')) { reviewed('legacy'); return; }
        if (!Number.isFinite(created) || created > received + 60000 || received - created >= lifetimeMs) { unavailable('expired'); return; }
        let boundAccount = null;
        async function attempt() {
            timer = null;
            if (stamp !== epoch) return;
            if (now() - created >= lifetimeMs) { unavailable('expired'); return; }
            const account = getAccount();
            if (account) {
                if (boundAccount && account !== boundAccount) { unavailable('account'); return; }
                const tag = await accountTag(account);
                if (stamp !== epoch) return;
                if (getAccount() !== account) { unavailable('account'); return; }
                if (now() - created >= lifetimeMs) { unavailable('expired'); return; }
                if (tag !== intent.recipient_tag) { unavailable('account'); return; }
                boundAccount = account;
                if (typeof intent.thread_id !== 'string' || !intent.thread_id || intent.thread_id.length > 4096) { reviewed(intent.kind); return; }
                const target = findConversation(intent.thread_id);
                if (target) {
                    const valid = typeof target.id === 'string' && target.id.length > 0 && target.id.length <= 4096
                        && ['dm', 'local_dm', 'room', 'local_room'].includes(target.type)
                        && (target.id === intent.thread_id || target.peer_reference === intent.thread_id && ['dm', 'local_dm'].includes(target.type));
                    if (!valid) { unavailable('unavailable'); return; }
                    const opened = openConversation(target);
                    if (opened === false && stamp === epoch && getAccount() === account) unavailable('unavailable');
                    else if (stamp === epoch) pendingId = null;
                    return;
                }
            }
            if (stamp === epoch) timer = setTimer(() => { attempt().catch(() => { if (stamp === epoch) unavailable('unavailable'); }); }, 500);
        }
        attempt().catch(() => { if (stamp === epoch) unavailable('unavailable'); });
    }
    return { receive, cancel };
}
