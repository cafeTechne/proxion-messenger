import { describe, it, expect, vi, beforeEach } from 'vitest';


import { createView, appendSidebarEmpty, mergeDmSnapshot, dropSupersededContactRows } from './view.js';

let els, host, sent, calls;
function mkEl(over = {}) {
  const el = {
    _children: [], id: '', className: '', title: '', innerHTML: '', innerText: '', textContent: '',
    style: {}, dataset: {},
    classList: { _s: new Set(), add(c){this._s.add(c);}, remove(c){this._s.delete(c);}, contains(c){return this._s.has(c);} },
    setAttribute(k, v){ this.dataset[k] = v; },
    removeAttribute(k){ delete this.dataset[k]; },
    addEventListener() {}, click() { if (this.onclick) this.onclick(); },
    appendChild(c){ this._children.push(c); return c; },
    remove() {},
    querySelectorAll(){ return []; }, querySelector(){ return null; },
    onclick: null,
    ...over,
  };
  return el;
}

beforeEach(() => {
  els = {};
  sent = [];
  calls = {};
  host = {
    socket: { readyState: 1, send: (m) => sent.push(JSON.parse(m)) },
    activeView: null, messageMap: { stale: 1 }, allMessages: [{ thread_id: 'x' }],
    currentRoomMembers: ['old'],
    peerDidToCertId: { stale: 'x' }, threadNames: {}, roomInviteUrls: {},
    roomCreatorOf: new Set(['room-own']), unreadCounts: {}, mutedThreads: new Set(),
  };
  global.WebSocket = { OPEN: 1 };
  global.window = { innerWidth: 1200 };
  global.localStorage = { getItem: () => null, setItem: () => {} };
  global.CSS = { escape: (s) => s };
  global.document = {
    getElementById: (id) => (id in els ? els[id] : null),
    createElement: () => mkEl(),
    querySelectorAll: () => [],
  };
  // common elements
  ['chat-header-name','message-feed','members-toggle','leave-room-btn','delete-room-btn',
   'members-panel','start-call-btn','invite-btn','contacts-list','contacts-section',
   'room-list','disappear-timer-select','integrations-btn','room-list-empty-hint']
    .forEach(id => { els[id] = mkEl(); });
});

function spy(name) { return vi.fn((...a) => { (calls[name] = calls[name] || []).push(a); }); }

function make() {
  return createView({
    getSocket: () => host.socket,
    setActiveView: (v) => { host.activeView = v; },
    setMessageMap: (m) => { host.messageMap = m; },
    setAllMessages: (a) => { host.allMessages = a; },
    setCurrentRoomMembers: (c) => { host.currentRoomMembers = c; },
    getPeerDidToCertId: () => host.peerDidToCertId, getThreadNames: () => host.threadNames,
    getRoomInviteUrls: () => host.roomInviteUrls, getRoomCreatorOf: () => host.roomCreatorOf,
    getUnreadCounts: () => host.unreadCounts, getMutedThreads: () => host.mutedThreads,
    updateE2EStatus: spy('updateE2EStatus'),
    updateIdentityFingerprint: spy('updateIdentityFingerprint'), closeMentionDropdown: spy('closeMentionDropdown'),
    updateSidebarBadge: spy('updateSidebarBadge'), sendUpdateLastRead: spy('sendUpdateLastRead'),
    loadRoomHistory: spy('loadRoomHistory'), closeSidebar: spy('closeSidebar'),
    updateDisappearBanner: spy('updateDisappearBanner'), requestRoomMembers: spy('requestRoomMembers'),
    renderMembersPanel: spy('renderMembersPanel'), updateVoiceChannels: spy('updateVoiceChannels'),
    openSidebarCtx: spy('openSidebarCtx'), resetDateDivider: spy('resetDateDivider'),
    getActiveView: () => host.activeView,
  });
}

describe('openContactThread', () => {
  it('sets a dm view, resets message state, and fetches history', () => {
    make().openContactThread({ certificate_id: 'cert-9', peer_did: 'did:key:zBob', display_name: 'Bob' });
    expect(host.activeView).toMatchObject({ type: 'dm', id: 'cert-9', certId: 'cert-9', peerDid: 'did:key:zBob', local: false });
    expect(host.messageMap).toEqual({});       // reset
    expect(host.allMessages).toEqual([]);       // reset
    expect(calls.resetDateDivider).toBeTruthy();
    expect(sent).toEqual([
      { cmd: 'read_dm', cert_id: 'cert-9' },
      { cmd: 'mark_read', thread_id: 'cert-9' },
      { cmd: 'get_peer_device_keys', peer_webid: 'did:key:zBob' },
    ]);
    expect(host.unreadCounts['cert-9']).toBe(0);
    expect(calls.updateE2EStatus[0]).toEqual(['did:key:zBob']);
  });
});

describe('opening a thread on a phone', () => {
  it('closes the sidebar for every kind of thread, never toggles it', () => {
    global.window = { innerWidth: 390 };
    const v = make();
    v.openContactThread({ certificate_id: 'cert-9', peer_did: 'did:key:zBob', display_name: 'Bob' });
    v.openLocalDmThread('dm-1', 'Carol', 'did:key:zCarol');
    expect(calls.closeSidebar).toHaveLength(2);
  });
  it('leaves the sidebar alone on a desktop', () => {
    make().openContactThread({ certificate_id: 'cert-9', peer_did: 'did:key:zBob', display_name: 'Bob' });
    expect(calls.closeSidebar).toBeUndefined();
  });
});

describe('openLocalDmThread', () => {
  it('sets a local_dm view, resets members, marks read, loads history', () => {
    make().openLocalDmThread('dm-1', 'Carol', 'did:key:zCarol');
    expect(host.activeView).toMatchObject({ type: 'local_dm', id: 'dm-1', local: true, peerWebid: 'did:key:zCarol' });
    expect(host.currentRoomMembers).toEqual([]);
    expect(sent).toContainEqual({ cmd: 'mark_read', thread_id: 'dm-1' });
    // mark_read moves the read marker; no second update_last_read per open.
    expect(calls.sendUpdateLastRead || []).toEqual([]);
    expect(calls.loadRoomHistory[0]).toEqual(['dm-1']);
  });

  it('sets aria-current on the opened DM row and clears it from the previous nav row', () => {
    const prev = mkEl();
    prev.classList.add('active');
    prev.setAttribute('aria-current', 'true');
    const dmLi = mkEl();
    els['nav-dm-1'] = dmLi;
    global.document.querySelectorAll = (sel) => (sel === 'nav li' ? [prev, dmLi] : []);
    make().openLocalDmThread('dm-1', 'Carol', 'did:key:zCarol');
    expect(prev.classList.contains('active')).toBe(false);
    expect(prev.dataset['aria-current']).toBeUndefined();
    expect(dmLi.classList.contains('active')).toBe(true);
    expect(dmLi.dataset['aria-current']).toBe('true');
  });
});

describe('renderContacts', () => {
  it('resets peerDidToCertId in place and rebuilds the map', () => {
    const original = host.peerDidToCertId;
    make().renderContacts([{ certificate_id: 'c1', peer_did: 'did:key:zA', display_name: 'A' }]);
    expect(host.peerDidToCertId).toBe(original);          // same object (mutated in place)
    expect(host.peerDidToCertId).toEqual({ 'did:key:zA': 'c1' });
    expect(host.peerDidToCertId.stale).toBeUndefined();   // cleared
  });
  it('names the contact thread and renders no list of its own (contacts are DM rows)', () => {
    make().renderContacts([{ certificate_id: 'c1', peer_did: 'did:key:zA', display_name: 'A' }]);
    expect(host.threadNames.c1).toBe('A');
    expect(els['contacts-list']?._children?.length ?? 0).toBe(0);
  });
  it('an empty list (last contact removed) leaves nobody mapped', () => {
    const v = make();
    v.renderContacts([{ certificate_id: 'c1', peer_did: 'did:key:zA', display_name: 'A' }]);
    v.renderContacts([]);
    expect(host.peerDidToCertId).toEqual({});
    expect(v.openContactByDid('did:key:zA')).toBe(false);
  });
  it('openContactByDid opens a listed contact and reports an unknown one', () => {
    const v = make();
    v.renderContacts([{ certificate_id: 'c1', peer_did: 'did:key:zA', display_name: 'A' }]);
    expect(v.openContactByDid('did:key:zA')).toBe(true);
    expect(host.activeView).toMatchObject({ type: 'dm', id: 'c1' });
    expect(v.openContactByDid('did:key:zNobody')).toBe(false);
  });
});

describe('addRoomToSidebar + its click', () => {
  it('adds a room li and, on click, opens a local_room view', () => {
    const v = make();
    v.addRoomToSidebar('room-own', 'My Room', 'https://gw/?join=AB');
    expect(host.roomInviteUrls['room-own']).toBe('https://gw/?join=AB');
    const li = els['room-list']._children[0];
    expect(li).toBeTruthy();
    li.onclick();
    expect(host.activeView).toMatchObject({ type: 'local_room', id: 'room-own', local: true });
    expect(sent).toContainEqual({ cmd: 'mark_read', thread_id: 'room-own' });
    expect(calls.loadRoomHistory[0]).toEqual(['room-own', 100]);
    expect(calls.requestRoomMembers[0]).toEqual(['room-own']);
  });
  it('does not re-add an existing room', () => {
    els['nav-dup'] = mkEl();
    const v = make();
    v.addRoomToSidebar('dup', 'Dup', '');
    expect(els['room-list']._children).toHaveLength(0);
  });
  it('keeps the full room name in a title, since the row ellipsizes it', () => {
    const v = make();
    v.addRoomToSidebar('room-long', 'A very long <room> name', '');
    const li = els['room-list']._children[0];
    expect(li.innerHTML).toContain('class="room-item-name" title="A very long &lt;room&gt; name"');
  });
});

describe('populateSidebar + its click', () => {
  it('builds room items whose click sends read_room and updates voice channels', () => {
    const v = make();
    v.populateSidebar('room-list', [{ id: 'r9', name: 'Nine' }], 'room');
    const li = els['room-list']._children[0];
    const prev = mkEl();
    prev.classList.add('active');
    prev.setAttribute('aria-current', 'true');
    global.document.querySelectorAll = (sel) => (sel === 'nav li' ? [prev, li] : []);
    li.onclick();
    expect(host.activeView).toMatchObject({ type: 'room', id: 'r9', name: 'Nine' });
    expect(sent).toContainEqual({ cmd: 'read_room', room_id: 'r9' });
    expect(calls.updateVoiceChannels[0]).toEqual(['r9']);
    expect(prev.classList.contains('active')).toBe(false);
    expect(prev.dataset['aria-current']).toBeUndefined();
    expect(li.classList.contains('active')).toBe(true);
    expect(li.dataset['aria-current']).toBe('true');
  });

  it('keeps the open room marked when the list is rebuilt under it', () => {
    const v = make();
    host.activeView = { type: 'room', id: 'r2', name: 'Two' };
    v.populateSidebar('room-list', [{ id: 'r1', name: 'One' }, { id: 'r2', name: 'Two' }], 'room');
    const [one, two] = els['room-list']._children;
    expect(one.classList.contains('active')).toBe(false);
    expect(two.classList.contains('active')).toBe(true);
    expect(two.dataset['aria-current']).toBe('true');
  });

  it('renders an actionable CTA when the list is empty (G3/G4)', () => {
    const v = make();
    const ctaBtn = mkEl();
    const createRoomClick = vi.fn();
    els['create-room-btn'] = mkEl({ onclick: createRoomClick });
    let li;
    global.document.createElement = () => (li = mkEl({ querySelector: () => ctaBtn }));
    v.populateSidebar('room-list', [], 'room');
    expect(li.className).toBe('sidebar-empty');
    expect(li.innerHTML).toContain('control.createRoom');
    ctaBtn.onclick();                       // user taps the CTA
    expect(createRoomClick).toHaveBeenCalled();
  });

  it('appendSidebarEmpty gives the DM list the same add-contact CTA', () => {
    const list = mkEl();
    const addPeerClick = vi.fn();
    els['add-peer-btn'] = mkEl({ onclick: addPeerClick });
    const ctaBtn = mkEl();
    global.document.createElement = () => mkEl({ querySelector: () => ctaBtn });
    appendSidebarEmpty(list, 'dm-list');
    expect(list._children).toHaveLength(1);
    expect(list._children[0].className).toBe('sidebar-empty');
    expect(list._children[0].innerHTML).toContain('sidebar.empty.dms');
    ctaBtn.onclick();
    expect(addPeerClick).toHaveBeenCalled();
  });

  it('renders no CTA for lists without an empty-state mapping', () => {
    const v = make();
    els['voice-list'] = mkEl();
    v.populateSidebar('voice-list', [], 'room');
    expect(els['voice-list']._children.length).toBe(0);
  });
});

describe('_navigateToThread', () => {
  it('clicks the matching nav element', () => {
    const clicked = vi.fn();
    els['nav-t1'] = mkEl({ onclick: clicked });
    make()._navigateToThread('t1');
    expect(clicked).toHaveBeenCalled();
  });
  it('is a no-op for a falsy id', () => {
    expect(() => make()._navigateToThread('')).not.toThrow();
  });
});

describe('opening a conversation (chat conventions)', () => {
  function makeWith(onViewOpened) {
    return createView({
      getSocket: () => host.socket,
      setActiveView: (v) => { host.activeView = v; },
      setMessageMap: (m) => { host.messageMap = m; },
      setAllMessages: (a) => { host.allMessages = a; },
      setCurrentRoomMembers: (c) => { host.currentRoomMembers = c; },
      getPeerDidToCertId: () => host.peerDidToCertId, getThreadNames: () => host.threadNames,
      getRoomInviteUrls: () => host.roomInviteUrls, getRoomCreatorOf: () => host.roomCreatorOf,
      getUnreadCounts: () => host.unreadCounts, getMutedThreads: () => host.mutedThreads,
      updateE2EStatus() {}, updateIdentityFingerprint() {}, closeMentionDropdown() {},
      updateSidebarBadge() {}, sendUpdateLastRead: () => sent.push({ cmd: 'update_last_read' }),
      loadRoomHistory: (id) => sent.push({ cmd: 'load_history', id }), closeSidebar() {},
      updateDisappearBanner() {}, requestRoomMembers() {}, renderMembersPanel() {},
      updateVoiceChannels() {}, openSidebarCtx() {}, resetDateDivider() {},
      onViewOpened,
    });
  }
  it('calls onViewOpened after the view is set, for rooms and DMs', () => {
    const seen = [];
    const v = makeWith(() => seen.push(host.activeView && host.activeView.id));
    v.openLocalDmThread('dm-1', 'Carol', 'did:key:zCarol');
    v.addRoomToSidebar('room-own', 'My Room', '');
    els['room-list']._children[0].onclick();
    v.openContactThread({ certificate_id: 'cert-9', peer_did: 'did:key:zBob', display_name: 'Bob' });
    expect(seen).toEqual(['dm-1', 'room-own', 'cert-9']);
  });
  it('requests history before moving the read marker, so the divider sees the old one', () => {
    const v = makeWith(() => {});
    v.openLocalDmThread('dm-1', 'Carol', 'did:key:zCarol');
    const order = sent.map(m => m.cmd);
    expect(order.indexOf('load_history')).toBeLessThan(order.indexOf('mark_read'));
    sent.length = 0;
    v.addRoomToSidebar('room-own', 'My Room', '');
    els['room-list']._children[0].onclick();
    const order2 = sent.map(m => m.cmd);
    expect(order2.indexOf('load_history')).toBeLessThan(order2.indexOf('mark_read'));
  });
  it('moves the read marker with one command per open (mark_read, no update_last_read)', () => {
    const v = makeWith(() => {});
    v.openLocalDmThread('dm-1', 'Carol', 'did:key:zCarol');
    v.addRoomToSidebar('room-own', 'My Room', '');
    els['room-list']._children[0].onclick();
    const cmds = sent.map(m => m.cmd);
    expect(cmds.filter(c => c === 'mark_read')).toHaveLength(2);
    expect(cmds).not.toContain('update_last_read');
  });
});

describe('switching views resets every header control', () => {
  const shown = (id) => els[id].style.display !== 'none';
  beforeEach(() => { els['start-video-call-btn'] = mkEl(); });

  it('a room opened after a DM drops the E2E badge, Verify and the call buttons', () => {
    const v = make();
    v.openContactThread({ certificate_id: 'cert-9', peer_did: 'did:key:zBob', display_name: 'Bob' });
    expect(calls.updateE2EStatus.at(-1)).toEqual(['did:key:zBob']);
    expect(shown('start-call-btn')).toBe(true);
    v.addRoomToSidebar('room-own', 'Mine', '');
    els['room-list']._children[0].onclick();
    expect(calls.updateE2EStatus.at(-1)).toEqual([null]);
    expect(calls.updateIdentityFingerprint.at(-1)).toEqual([null]);
    expect(shown('start-call-btn')).toBe(false);
    expect(shown('start-video-call-btn')).toBe(false);
    expect(shown('members-toggle')).toBe(true);
    expect(shown('leave-room-btn')).toBe(true);
    expect(shown('delete-room-btn')).toBe(true);
  });

  it('a cert DM opened after a room hides Members, Leave room and Delete room', () => {
    const v = make();
    v.addRoomToSidebar('room-own', 'Mine', 'https://gw/?join=AB');
    els['room-list']._children[0].onclick();
    els['members-panel'].style.display = 'block';
    v.openContactThread({ certificate_id: 'cert-9', peer_did: 'did:key:zBob', display_name: 'Bob' });
    for (const id of ['members-toggle', 'leave-room-btn', 'delete-room-btn', 'invite-btn', 'members-panel']) {
      expect(shown(id), id).toBe(false);
    }
    expect(calls.updateE2EStatus.at(-1)).toEqual(['did:key:zBob']);
  });

  it('a pod room from the sidebar list clears the DM badge too', () => {
    const v = make();
    v.openLocalDmThread('dm-1', 'Carol', 'did:key:zCarol');
    v.populateSidebar('room-list', [{ id: 'pod-room', name: 'Pod' }], 'room');
    els['room-list']._children[0].onclick();
    expect(calls.updateE2EStatus.at(-1)).toEqual([null]);
    expect(shown('start-call-btn')).toBe(false);
  });
});

describe('mergeDmSnapshot (get_dms reply)', () => {
  it('adds a cross-gateway contact thread with its name and marks it a contact thread', () => {
    const peers = {};
    const changed = mergeDmSnapshot(peers, [
      { cert_id: 'cert-1', peer_webid: 'did:key:zAlice', display_name: 'Alice', local: false },
      { cert_id: 'local-x', peer_webid: 'did:key:zX', display_name: null, local: true },
    ]);
    expect(changed).toBe(true);
    expect(peers['cert-1']).toEqual({ display_name: 'Alice', peer_webid: 'did:key:zAlice', cert: true });
    expect(peers['local-x']).toEqual({ display_name: null, peer_webid: 'did:key:zX' });
  });

  it('keeps rows the snapshot does not list (an empty reply clears nothing)', () => {
    const peers = { 'local-y': { display_name: 'Yan', peer_webid: 'did:key:zY' } };
    expect(mergeDmSnapshot(peers, [])).toBe(false);
    expect(mergeDmSnapshot(peers, undefined)).toBe(false);
    expect(peers).toEqual({ 'local-y': { display_name: 'Yan', peer_webid: 'did:key:zY' } });
  });

  it('keeps a known name and only fills one that is missing', () => {
    const peers = {
      a: { display_name: 'Known', peer_webid: 'did:key:zA' },
      b: { display_name: null, peer_webid: 'did:key:zB' },
    };
    mergeDmSnapshot(peers, [
      { cert_id: 'a', peer_webid: 'did:key:zA', display_name: 'Other' },
      { cert_id: 'b', peer_webid: 'did:key:zB', display_name: 'Bea', local: false },
      { peer_webid: 'did:key:zNoId' },
    ]);
    expect(peers.a.display_name).toBe('Known');
    expect(peers.b).toEqual({ display_name: 'Bea', peer_webid: 'did:key:zB', cert: true });
    expect(Object.keys(peers)).toEqual(['a', 'b']);
  });
});

describe('dropSupersededContactRows', () => {
  it('keeps one contact row per person, the first one listed', () => {
    const peers = {
      old: { display_name: 'Alice', peer_webid: 'did:key:zAlice', cert: true },
      'local-x': { display_name: 'X', peer_webid: 'did:key:zAlice' },
    };
    mergeDmSnapshot(peers, [{ cert_id: 'new', peer_webid: 'did:key:zAlice', local: false }]);
    const changed = dropSupersededContactRows(peers, [
      { certificate_id: 'new', peer_did: 'did:key:zAlice' },
      { certificate_id: 'old', peer_did: 'did:key:zAlice' },
    ]);
    expect(changed).toBe(true);
    expect(Object.keys(peers).sort()).toEqual(['local-x', 'new']);
  });
  it('changes nothing when every person has one row', () => {
    const peers = { c1: { peer_webid: 'did:key:zA', cert: true } };
    expect(dropSupersededContactRows(peers, [{ certificate_id: 'c1', peer_did: 'did:key:zA' }])).toBe(false);
    expect(dropSupersededContactRows(peers, [])).toBe(false);
    expect(Object.keys(peers)).toEqual(['c1']);
  });
});
