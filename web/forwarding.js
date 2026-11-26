// A picker is a scoped selection, not a saved plaintext gateway command.
// Adapters classify and read actual authorized sources, then use the normal
// destination sender. Once admission commits, the resulting copy is independent.
const viewKey = view => JSON.stringify([view?.id, view?.type, view?.peerWebid || view?.peerDid || '']);
const targetKey = target => JSON.stringify([target?.id, target?.type, target?.peerWebId || '']);
const clone = value => JSON.parse(JSON.stringify(value));

export function createForwarding({ getScope, getSocket, getView, getViewRevision, sourceFor,
    getTargets, loadSource, openDestination, sendCopy, onUnavailable = () => {}, newId = () => crypto.randomUUID() }) {
    let epoch = 0;
    function cancel() { epoch++; }
    function begin(messageId) {
        const stamp = ++epoch, scope = getScope(), socket = getSocket(), origin = viewKey(getView()), revision = getViewRevision();
        const source = sourceFor(messageId, getView());
        if (!source || source.messageId !== messageId || source.threadId !== getView()?.id) return null;
        const frozen = clone(source), identity = JSON.stringify(frozen);
        let busy = false, admitted = false, navigated = false;
        const sameScope = () => stamp === epoch && scope === getScope() && socket === getSocket();
        const originCurrent = () => {
            if (!sameScope() || revision !== getViewRevision() || origin !== viewKey(getView())) return false;
            try { return identity === JSON.stringify(sourceFor(messageId, getView())); } catch { return false; }
        };
        const targets = getTargets(frozen).filter(target => target?.id && ['dm', 'local_dm', 'room', 'local_room'].includes(target.type)).map(clone);
        return { source: frozen, targets,
            async send(targetId, pickerCurrent = () => true) {
                if (busy || admitted || !pickerCurrent() || !originCurrent()) return { queued: false, navigated };
                const target = targets.find(row => row.id === targetId);
                const listed = () => getTargets(frozen).some(row => targetKey(row) === targetKey(target));
                if (!target || !listed()) { onUnavailable(); return { queued: false, navigated }; }
                busy = true;
                let current = () => pickerCurrent() && originCurrent() && listed();
                try {
                    const payload = await loadSource(frozen, current);
                    if (!payload || !current()) return { queued: false, navigated };
                    if (openDestination(target) === false) { if (sameScope()) onUnavailable(); return { queued: false, navigated }; }
                    navigated = true;
                    const selected = viewKey(getView()), selectedRevision = getViewRevision();
                    if (getView()?.id !== target.id || getView()?.type !== target.type
                        || target.peerWebId && (getView()?.peerWebid || getView()?.peerDid) !== target.peerWebId) { onUnavailable(); return { queued: false, navigated }; }
                    current = () => sameScope() && (admitted || (pickerCurrent() && selected === viewKey(getView())
                        && selectedRevision === getViewRevision() && listed()));
                    if (!current()) return { queued: false, navigated };
                    const id = newId();
                    const result = await sendCopy({ id, source: frozen, payload, target, current,
                        onAdmitted: () => { admitted = true; } });
                    if (result?.queued === true) admitted = true;
                    return { queued: admitted, navigated, id };
                } catch {
                    if (sameScope() && !admitted) onUnavailable();
                    return { queued: admitted, navigated };
                } finally { busy = false; }
            },
        };
    }
    return { begin, cancel };
}
