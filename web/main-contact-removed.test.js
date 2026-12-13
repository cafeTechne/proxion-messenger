import { expect, it, vi } from 'vitest';
import { createContactEvents } from './events-contacts.js';

function fixture() {
    const dependencies = {
        localDmPeers: { 'cert-1': { peer_did: 'did:key:z6MkBob' } }, renderDmSidebar: vi.fn(),
        _clearUnread: vi.fn(), activeView: null, updatePageTitle: vi.fn(), _showThreadClosed: vi.fn(),
        t: key => key, document: { getElementById: () => null }, socket: null, WebSocket: { OPEN: 1 },
        dmHistoryDeleteThread: vi.fn(), peerDidToCertId: null, showToast: vi.fn(),
        podDeleteContact: vi.fn(async () => {}),
    };
    const handle = createContactEvents(dependencies);
    return { app: { dispatch: handle }, dependencies };
}

it.each(['contact_revoked', 'contact_removed_by_peer'])(
    'deletes the pod copy of the contact on %s so a later pod login cannot restore it', type => {
        const h = fixture();
        h.app.dispatch({ type, cert_id: 'cert-1' });
        expect(h.dependencies.podDeleteContact).toHaveBeenCalledWith('cert-1');
    });

it('leaves the pod alone when the event names no certificate', () => {
    const h = fixture();
    h.app.dispatch({ type: 'contact_revoked' });
    expect(h.dependencies.podDeleteContact).not.toHaveBeenCalled();
});
