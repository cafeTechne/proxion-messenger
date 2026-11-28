// Account-bound export/import. A ticket is usable only by its requesting intent.
export function createAccountTransfer({ getScope, getSocket, getUrl, getHeaders = () => ({}),
    fetch: fetchData = (...args) => fetch(...args), saveBlob, onPending = () => {},
    onFailure = () => {}, onImported = () => {}, timeoutMs = 5000 }) {
    let active = null, serial = 0;
    const instance = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
    function finish(operation) {
        if (active !== operation) return;
        active = null;
        clearTimeout(operation.timer);
        operation.resolve?.('');
        onPending(false);
    }
    function reset() { if (active) finish(active); }
    async function run(purpose, file) {
        if (active && !active.current()) reset();
        if (active) return false;
        const scope = getScope(), socket = getSocket();
        if (!socket || socket.readyState !== 1) { onFailure(purpose, null, 'offline'); return false; }
        const operation = { purpose, request_id: `${instance}-${++serial}`, socket };
        operation.current = () => active === operation && scope === getScope()
            && socket === getSocket() && socket.readyState === 1;
        // Freeze the destination and headers before any await.
        let baseUrl, headers;
        try { baseUrl = getUrl('/' + purpose); headers = { ...getHeaders() }; }
        catch { onFailure(purpose, null, 'setup'); return false; }
        active = operation;
        onPending(true);
        let status = null;
        try {
            const ticketPromise = new Promise(resolve => {
                operation.resolve = resolve;
                operation.timer = setTimeout(() => resolve(''), timeoutMs);
            });
            try {
                if (socket.send(JSON.stringify({ cmd: 'export_ticket', purpose, request_id: operation.request_id })) === false) operation.resolve('');
            } catch { operation.resolve(''); }
            const ticket = await ticketPromise;
            clearTimeout(operation.timer);
            operation.resolve = null;
            if (!operation.current()) return false;
            if (!ticket) throw new Error('ticket_unconfirmed');
            const url = baseUrl + '?ticket=' + encodeURIComponent(ticket);
            let options;
            if (purpose === 'import') {
                const body = await file.text();
                if (!operation.current()) return false;
                options = { method: 'POST', body, headers: { ...headers, 'Content-Type': 'application/json' } };
            }
            const response = await fetchData(url, options);
            if (!operation.current()) return false;
            status = response.status;
            if (purpose === 'export') {
                if (!response.ok) throw new Error('export_failed');
                const blob = await response.blob();
                if (!operation.current()) return false;
                saveBlob(blob);
            } else {
                const result = await response.json();
                if (!operation.current()) return false;
                if (!response.ok || result.status !== 'ok') {
                    onFailure(purpose, status, result.error); return false;
                }
                onImported(result);
            }
            return true;
        } catch {
            if (operation.current()) onFailure(purpose, status);
            return false;
        } finally { finish(operation); }
    }
    function handleTicket(event) {
        const operation = active;
        if (!operation || !operation.current() || event.request_id !== operation.request_id
            || event.purpose !== operation.purpose || typeof event.ticket !== 'string' || !event.ticket) return false;
        operation.resolve?.(event.ticket);
        return true;
    }
    return { exportData: () => run('export'), importData: file => run('import', file), handleTicket, reset };
}
