// Gateway-free presence: account-owned heartbeat and contact subscriptions.
export function statusFromHeartbeat(doc, nowMs, { onlineMs = 45000, awayMs = 300000 } = {}) {
    if (!doc || !Number.isFinite(doc.heartbeat) || !doc.heartbeat) return { status: 'offline', lastSeen: 0 };
    const lastSeen = doc.heartbeat;
    if (doc.status === 'offline') return { status: 'offline', lastSeen };
    const basis = Number.isFinite(doc.serverMs) && doc.serverMs > 0 ? doc.serverMs : lastSeen;
    const age = nowMs - basis;
    if (age <= onlineMs) return { status: ['online', 'away', 'busy'].includes(doc.status) ? doc.status : 'online', lastSeen };
    return { status: age <= awayMs ? 'away' : 'offline', lastSeen };
}

export function createWebPresence({ pod, notify, handleEvent, getContacts, peerPodRoot,
    now = () => Date.now(), heartbeatMs = 30000, maxSubs = 100, getScope = () => '' }) {
    let timer = null, started = false, stopped = false, epoch = 0, writing = null;
    let owner = getScope(), onUnload = null, onVisibility = null;
    const _subs = new Map(), records = new Map();
    const owned = () => !stopped && owner === getScope();
    const hidden = () => typeof document !== 'undefined' && document.hidden;

    function beat(status) {
        if (!owned()) return Promise.resolve(false);
        const desired = status || (hidden() ? 'away' : 'online'), stamp = epoch;
        if (writing) {
            if (writing.status === desired) return writing.promise;
            return writing.promise.then(() => stamp === epoch && owned() ? beat(desired) : false);
        }
        const operation = { status: desired, promise: null }; writing = operation;
        let result;
        try { result = pod.podWritePresence(desired); } catch { result = false; }
        operation.promise = Promise.resolve(result).then(value => value !== false, () => false)
            .finally(() => { if (writing === operation) writing = null; });
        return operation.promise;
    }

    async function refresh(webid, record) {
        if (!owned() || records.get(webid) !== record) return;
        const serial = ++record.serial, stamp = epoch;
        const doc = await pod.podReadPresence(peerPodRoot(webid));
        if (!owned() || stamp !== epoch || records.get(webid) !== record || serial !== record.serial) return;
        const { status, lastSeen } = statusFromHeartbeat(doc, now());
        const date = lastSeen ? new Date(lastSeen) : null;
        handleEvent({ type: 'presence_update', webid, status,
            updated_at: date && Number.isFinite(date.getTime()) ? date.toISOString() : null });
    }

    function remove(webid) {
        const unsub = _subs.get(webid); records.delete(webid); _subs.delete(webid);
        try { unsub?.(); } catch { /* a closed watch must not retain other contacts */ }
    }
    function subscribeContact(webid) {
        if (!owned() || typeof webid !== 'string' || !webid || _subs.has(webid) || _subs.size >= maxSubs) return;
        const record = { serial: 0 }; records.set(webid, record); _subs.set(webid, () => {});
        refresh(webid, record).catch(() => {});
        try {
            const url = pod.presenceUrlFor(peerPodRoot(webid));
            if (url && notify?.watchResource) {
                const unsubscribe = notify.watchResource(url, () => { refresh(webid, record).catch(() => {}); });
                _subs.set(webid, typeof unsubscribe === 'function' ? unsubscribe : () => {});
            }
        } catch { remove(webid); }
    }
    function syncContacts() {
        if (!owned()) return;
        const contacts = new Set(getContacts ? getContacts() : []);
        for (const webid of _subs.keys()) if (!contacts.has(webid)) remove(webid);
        for (const webid of contacts) subscribeContact(webid);
    }
    function start() {
        if (started && owned()) return;
        if (owner !== getScope()) stop();
        owner = getScope(); stopped = false; started = true;
        beat('online'); timer = setInterval(() => { beat(); }, heartbeatMs); syncContacts();
        if (typeof window !== 'undefined' && window.addEventListener) {
            onUnload = () => {
                if (!owned()) return;
                try { Promise.resolve(pod.podWritePresence('offline')).catch(() => {}); } catch { /* best effort on page exit */ }
            }; onVisibility = () => { beat(); };
            window.addEventListener('beforeunload', onUnload);
            document.addEventListener('visibilitychange', onVisibility);
        }
    }
    function stop() {
        stopped = true; started = false; epoch++; writing = null;
        if (timer !== null) clearInterval(timer); timer = null;
        if (typeof window !== 'undefined' && window.removeEventListener) {
            if (onUnload) window.removeEventListener('beforeunload', onUnload);
            if (onVisibility) document.removeEventListener('visibilitychange', onVisibility);
        }
        onUnload = onVisibility = null;
        for (const webid of [..._subs.keys()]) remove(webid);
    }
    return { start, stop, beat, syncContacts, subscribeContact, _subs };
}
