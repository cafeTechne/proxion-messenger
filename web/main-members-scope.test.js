import { expect, it, vi } from 'vitest';
import { createRoomEvents } from './events-rooms.js';

const roster = [{ webid: 'https://alice.example/#me', display_name: 'Alice' }];
const replacement = [{ webid: 'https://bob.example/#me', display_name: 'Bob' }];

function fixture(view = { type: 'local_room', id: 'room-a' }, loggedIn = false) {
    let scope = 'alice';
    const dependencies = {
        activeView: view, currentRoomMembers: roster, renderMembersPanel: vi.fn(), _updateHeaderSubtitle: vi.fn(),
        document: { querySelector: () => null }, allMessages: [], _newThreadEmptyState: vi.fn(),
        roomCreatorOf: new Set(['room-a', 'room-b']), solidSession: { info: { isLoggedIn: loggedIn } },
        podReadRoomDescriptor: vi.fn(async id => ({ room_id: id, owner: 'alice', members: [] })),
        withMembers: (descriptor, members) => ({ ...descriptor, members }),
        signRoomDescriptor: vi.fn(async descriptor => ({ ...descriptor, signed: true })),
        podWriteRoomDescriptor: vi.fn(async () => true), _referenceScope: () => scope,
    };
    vi.stubGlobal('document', dependencies.document);
    const handle = createRoomEvents(dependencies);
    const app = { dispatch: handle, members: () => dependencies.currentRoomMembers };
    return { app, dependencies, switchAccount() { scope = 'bob'; } };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

it.each([
    [{ type: 'local_room', id: 'room-a' }, 'room-b'],
    [{ type: 'room', id: 'room-a' }, 'room-b'],
    [{ type: 'local_dm', id: 'room-a' }, 'room-a'],
    [null, 'room-a'],
])('does not replace the active roster for an unrelated view %j', (view, roomId) => {
    const h = fixture(view); h.app.dispatch({ type: 'room_members', room_id: roomId, members: replacement });
    expect(h.app.members()).toBe(roster);
    expect(h.dependencies.renderMembersPanel).not.toHaveBeenCalled();
    expect(h.dependencies._updateHeaderSubtitle).not.toHaveBeenCalled();
});

it.each(['room', 'local_room'])('updates the visible %s roster when its response matches', type => {
    const h = fixture({ type, id: 'room-a' });
    h.app.dispatch({ type: 'room_members', room_id: 'room-a', members: replacement });
    expect(h.app.members()).toBe(replacement);
    expect(h.dependencies.renderMembersPanel).toHaveBeenCalledWith(replacement);
    expect(h.dependencies._updateHeaderSubtitle).toHaveBeenCalledTimes(1);
});

it.each([undefined, null, {}, [null], [{ webid: 'https://bob.example/#me', display_name: {} }]])('ignores unusable member data %j without changing the UI or descriptor', async members => {
    const h = fixture(undefined, true); h.app.dispatch({ type: 'room_members', room_id: 'room-a', members }); await settle();
    expect(h.app.members()).toBe(roster);
    expect(h.dependencies.renderMembersPanel).not.toHaveBeenCalled();
    expect(h.dependencies.podReadRoomDescriptor).not.toHaveBeenCalled();
});

it('does not assign an untagged response to whichever room is now active', async () => {
    const h = fixture(undefined, true); h.app.dispatch({ type: 'room_members', members: replacement }); await settle();
    expect(h.app.members()).toBe(roster);
    expect(h.dependencies.podReadRoomDescriptor).not.toHaveBeenCalled();
});

it('still synchronizes a valid owned background descriptor without rendering it', async () => {
    const h = fixture(undefined, true); h.app.dispatch({ type: 'room_members', room_id: 'room-b', members: replacement });
    await vi.waitFor(() => expect(h.dependencies.podWriteRoomDescriptor).toHaveBeenCalled());
    expect(h.dependencies.renderMembersPanel).not.toHaveBeenCalled();
    expect(h.dependencies.podWriteRoomDescriptor).toHaveBeenCalledWith(expect.objectContaining({ room_id: 'room-b', members: replacement }));
});

it('does not sign a descriptor read that finishes after an account change', async () => {
    const h = fixture(undefined, true); let finish;
    h.dependencies.podReadRoomDescriptor.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    h.app.dispatch({ type: 'room_members', room_id: 'room-b', members: replacement });
    h.switchAccount(); finish({ room_id: 'room-b', owner: 'alice' }); await settle();
    expect(h.dependencies.signRoomDescriptor).not.toHaveBeenCalled();
    expect(h.dependencies.podWriteRoomDescriptor).not.toHaveBeenCalled();
});

it('does not write a descriptor whose signing finishes after an account change', async () => {
    const h = fixture(undefined, true); let finish;
    h.dependencies.signRoomDescriptor.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    h.app.dispatch({ type: 'room_members', room_id: 'room-b', members: replacement });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    h.switchAccount(); finish({ room_id: 'room-b', signed: true }); await settle();
    expect(h.dependencies.podWriteRoomDescriptor).not.toHaveBeenCalled();
});
