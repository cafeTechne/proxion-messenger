// Match each gateway reply to the lookup that sent it. Untagged legacy replies
// are safe only until an operation on that socket is cancelled or times out.
export function createPeerDiscovery({ getSocket, getContext, timeout = 8000,
    requestId = () => crypto.randomUUID(), later = setTimeout, cancelLater = clearTimeout }) {
    let pending = null;
    const ambiguous = new WeakSet();
    const current = operation => operation.socket === getSocket() && operation.context === getContext();
    function finish(operation, result, cancelled = false) {
        if (operation.done) return;
        operation.done = true;
        if (cancelled) ambiguous.add(operation.socket);
        cancelLater(operation.timer);
        if (pending === operation) pending = null;
        operation.resolve(result);
    }
    function reset() { if (pending) finish(pending, null, true); }
    function request(address) {
        if (pending && current(pending) && pending.address === address) return pending.promise;
        reset();
        const socket = getSocket();
        if (!socket || socket.readyState !== 1 || typeof address !== 'string' || !address) return Promise.resolve(null);
        const operation = { id: requestId(), address, socket, context: getContext() };
        operation.promise = new Promise(resolve => { operation.resolve = resolve; });
        pending = operation;
        operation.timer = later(() => finish(operation, null, true), timeout);
        try { socket.send(JSON.stringify({ cmd: 'discover_peer', address, request_id: operation.id })); }
        catch { finish(operation, null, true); }
        return operation.promise;
    }
    function receive(event) {
        const discovery = event?.type === 'peer_discovered' || event?.type === 'error'
            && (event.cmd === 'discover_peer' || ['peer_not_found', 'missing_address'].includes(event.code));
        if (!discovery) return false;
        const operation = pending;
        if (!operation) return true;
        if (!current(operation)) { reset(); return true; }
        if (event.request_id !== operation.id
            && (event.request_id != null || ambiguous.has(operation.socket))) return true;
        finish(operation, event.type === 'peer_discovered' ? event : null);
        return true;
    }
    return { request, receive, reset };
}
