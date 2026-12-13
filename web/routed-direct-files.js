// One direct-file panel over several services: the desktop's WebID contacts
// (pod-signalled) and its native did:key contacts (gateway-signalled). Calls
// that name a contact go to that contact's service; calls that name a transfer
// go to the service holding it.
export function createRoutedDirectFiles({ pick, services }) {
    const live = () => services().filter(Boolean);
    const byId = id => live().find(service => service.has?.(id)) || null;
    const peerCall = (name, fallback) => (peer, ...args) => {
        const service = pick(peer);
        return service?.[name] ? service[name](peer, ...args) : fallback();
    };
    const idCall = name => (id, ...args) => {
        const service = byId(id);
        return service?.[name] ? service[name](id, ...args) : Promise.resolve(name === 'readSource' ? null : { ok: false, reason: 'unavailable' });
    };
    return {
        send: peerCall('send', () => Promise.resolve({ ok: false, reason: 'unsupported_peer' })),
        list: peerCall('list', () => []),
        restorePeer: peerCall('restorePeer', () => Promise.resolve(false)),
        restoreTransfer: peerCall('restoreTransfer', () => Promise.resolve(false)),
        usage: peerCall('usage', () => Promise.reject(Error('Direct file context changed'))),
        compact: peerCall('compact', () => Promise.resolve({ ok: false, reason: 'unavailable' })),
        action: idCall('action'), resend: idCall('resend'), readSource: idCall('readSource'), releaseSource: idCall('releaseSource'),
        reselect: idCall('reselect'), discardCheckpoint: idCall('discardCheckpoint'),
        has: id => !!byId(id),
        ready: () => live().some(service => service.ready()),
        available: () => live().some(service => service.available?.()),
        newOffersPaused: () => live().length > 0 && live().every(service => service.newOffersPaused?.()),
        journalRevision: () => live().reduce((sum, service) => sum + (service.journalRevision?.() || 0), 0),
        drain: () => Promise.all(live().map(service => service.drain?.())),
        // Reconnects resume every live service; each adapter owns its own stop.
        start: () => Promise.all(live().map(service => service.start?.())),
        stop: () => {},
        setRoute: route => { for (const service of live()) service.setRoute?.(route); },
        async forgetFinished(options) {
            const results = await Promise.all(live().map(service => service.forgetFinished?.(options)));
            const done = results.filter(Boolean);
            return { ok: done.length > 0 && done.every(result => result.ok), forgotten: done.reduce((sum, result) => sum + (result.forgotten || 0), 0) };
        },
    };
}
