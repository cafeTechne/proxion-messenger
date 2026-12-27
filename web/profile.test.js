import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createProfile } from './profile.js';
import { setupDelegatedHandlers } from './setup-delegation.js';

let els;
function mkEl(over = {}) {
  return {
    style: {}, textContent: '', innerHTML: '', className: '', title: '',
    dataset: {}, onclick: null,
    classList: { add() {}, remove() {}, contains: () => false },
    getAttribute: () => null, querySelector: () => null, querySelectorAll: () => [],
    click: over.click, ...over,
  };
}
beforeEach(() => {
  els = {};
  global.document = {
    getElementById: (id) => {
      if (id in els) return els[id];
      // Sidebar nav entries only exist when a test sets them up.
      if (id.startsWith('nav-')) return null;
      return (els[id] = mkEl());
    },
  };
  global.window = { innerWidth: 1000, innerHeight: 800 };
  global.WebSocket = { OPEN: 1 };
});

function make(over = {}) {
  const sent = [];
  const socket = { readyState: 1, send: (s) => sent.push(JSON.parse(s)) };
  const userPresence = over.userPresence ?? {};
  const messageMap = over.messageMap ?? {};
  const profile = createProfile({
    getSocket: () => (over.socket === undefined ? socket : over.socket),
    showToast: () => {},
    getUserPresence: () => userPresence,
    getMessageMap: () => messageMap,
    openContactByDid: over.openContactByDid,
    openDirectMessage: over.openDirectMessage,
    addFriend: over.addFriend, isSelf: over.isSelf, isBlocked: over.isBlocked, isContact: over.isContact,
    getFriendship: over.getFriendship, getScope: over.getScope,
  });
  return { profile, sent, userPresence, messageMap };
}

describe('handlePresenceUpdate', () => {
  it('stores presence by webid', () => {
    const { profile, userPresence } = make();
    els['message-feed'] = mkEl({ querySelectorAll: () => [] });
    profile.handlePresenceUpdate({ webid: 'did:key:zBob', status: 'online', updated_at: 't' });
    expect(userPresence['did:key:zBob']).toEqual({ status: 'online', updated_at: 't', status_message: '' });
    // A contact's status message (relayed from their gateway) is kept for the profile card.
    profile.handlePresenceUpdate({ webid: 'did:key:zBob', status: 'busy', updated_at: 'u', status_message: 'at lunch' });
    expect(userPresence['did:key:zBob'].status_message).toBe('at lunch');
  });
  it('ignores events with no webid', () => {
    const { profile, userPresence } = make();
    profile.handlePresenceUpdate({ status: 'online' });
    expect(Object.keys(userPresence)).toHaveLength(0);
  });
});

describe('showProfileCard / hideProfileCard', () => {
  it('records the active webid and reveals the card', () => {
    const { profile } = make({ userPresence: { 'did:key:zBob': { status: 'online' } } });
    profile.showProfileCard('did:key:zBob', 'Bob', 50, 50);
    expect(profile.state.profileCardActive).toBe('did:key:zBob');
    expect(els['profile-name'].textContent).toBe('Bob');
    expect(els['profile-status-text'].textContent).toBe('presence.online');
  });
  it('hideProfileCard clears the active webid', () => {
    const { profile } = make();
    profile.state.profileCardActive = 'did:key:zBob';
    profile.hideProfileCard();
    expect(profile.state.profileCardActive).toBe(null);
  });
  it('measures card size and clamps both axes inside a 390px phone viewport', () => {
    global.window = { innerWidth: 390, innerHeight: 844 };
    global.document.documentElement = { dir: 'ltr' };
    els['profile-card'] = mkEl({ offsetWidth: 320, offsetHeight: 260 });
    const { profile } = make();
    // Near bottom-right edge: clamped with an 8px gutter.
    profile.showProfileCard('did:key:zBob', 'Bob', 360, 750);
    expect(els['profile-card'].style.left).toBe('62px');
    expect(els['profile-card'].style.top).toBe('576px');
    // Near top-left edge or negative coordinate: floored at 8px.
    profile.showProfileCard('did:key:zBob', 'Bob', -10, 2);
    expect(els['profile-card'].style.left).toBe('8px');
    expect(els['profile-card'].style.top).toBe('8px');
  });
  it('flips horizontally in RTL and clamps to the viewport floor', () => {
    global.window = { innerWidth: 1000, innerHeight: 800 };
    global.document.documentElement = { dir: 'rtl' };
    els['profile-card'] = mkEl({ offsetWidth: 320, offsetHeight: 240 });
    const { profile } = make();
    // Anchor near right edge in RTL: popover opens toward the inline-end (left).
    profile.showProfileCard('did:key:zBob', 'Bob', 900, 120);
    expect(els['profile-card'].style.left).toBe('580px');
    expect(els['profile-card'].style.top).toBe('120px');
    // Anchor near left edge in RTL: does not clip past 8px.
    profile.showProfileCard('did:key:zBob', 'Bob', 100, 120);
    expect(els['profile-card'].style.left).toBe('8px');
  });
});

describe('profileCardOpenDM', () => {
  it('opens a browser member DM through its WebID path without sending resolve_did', () => {
    const openDirectMessage = vi.fn(() => true);
    const { profile, sent } = make({ openDirectMessage });
    profile.state.profileCardActive = 'https://bob.example/profile/card#me';
    profile.profileCardOpenDM();
    expect(openDirectMessage).toHaveBeenCalledWith('https://bob.example/profile/card#me');
    expect(sent).toEqual([]);
    expect(profile.state.profileCardActive).toBe(null);
  });
  it('clicks an existing DM entry when present', () => {
    const click = vi.fn();
    const { profile } = make();
    profile.state.profileCardActive = 'did:key:zBob';
    const navId = 'nav-local-' + 'did:key:zBob'.replace(/[^a-zA-Z0-9]/g, '-');
    els[navId] = mkEl({ click });
    profile.profileCardOpenDM();
    expect(click).toHaveBeenCalled();
  });
  it("opens a friend's contact thread instead of a second chat", () => {
    const openContactByDid = vi.fn(() => true);
    const click = vi.fn();
    const { profile, sent } = make({ openContactByDid });
    profile.state.profileCardActive = 'did:key:zBob';
    els['nav-local-did-key-zBob'] = mkEl({ click });
    profile.profileCardOpenDM();
    expect(openContactByDid).toHaveBeenCalledWith('did:key:zBob');
    expect(click).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });
  it('sends resolve_did when no DM entry exists', () => {
    const { profile, sent } = make();
    profile.state.profileCardActive = 'did:key:zCarol';
    profile.profileCardOpenDM();
    expect(sent).toContainEqual({ cmd: 'resolve_did', did: 'did:key:zCarol' });
  });
});

describe('contact profile panel', () => {
  const DID = 'did:key:z6MkovEzDthDmJ395QGQkkykpLwcBHVMX9vyKEF5AGLXN6TH';
  function mk(opts = {}) {
    global.fetch = vi.fn(() => Promise.resolve({ ok: false }));
    return createProfile({
      getSocket: () => null, showToast: () => {},
      getUserPresence: () => opts.presence ?? {}, getMessageMap: () => ({}),
      isSelf: (w) => w === opts.self, isContact: (w) => w === opts.contact,
    });
  }
  it('uses the name the caller shows and live presence, not the DID', () => {
    mk({ presence: { [DID]: { status: 'online' } } }).showContactProfile(DID, 'Sam Okafor');
    expect(els['contact-profile-name'].textContent).toBe('Sam Okafor');
    expect(els['contact-profile-avatar'].textContent).toBe('S');
    expect(els['contact-profile-status'].innerHTML).toContain('online');
  });
  it('falls back to the distinguishing end of the DID', () => {
    mk().showContactProfile(DID);
    expect(els['contact-profile-name'].textContent).toBe('did:key:…' + DID.slice(-10));
  });
  it('hides empty gateway and fingerprint rows', () => {
    mk().showContactProfile(DID, 'Sam');
    expect(els['contact-profile-gateway'].hidden).toBe(true);
    expect(els['contact-profile-gateway-label'].hidden).toBe(true);
    expect(els['contact-profile-fingerprint-label'].hidden).toBe(true);
  });
  it('offers no DM or removal on your own profile', () => {
    mk({ self: DID, contact: DID }).showContactProfile(DID, 'Me');
    expect(els['contact-profile-dm-btn'].hidden).toBe(true);
    expect(els['contact-profile-remove-btn'].hidden).toBe(true);
  });
  it('offers removal only for an actual contact', () => {
    mk({ contact: 'did:key:zOther' }).showContactProfile(DID, 'Stranger');
    expect(els['contact-profile-dm-btn'].hidden).toBe(false);
    expect(els['contact-profile-remove-btn'].hidden).toBe(true);
    mk({ contact: DID }).showContactProfile(DID, 'Friend');
    expect(els['contact-profile-remove-btn'].hidden).toBe(false);
  });
});

describe('profile popover on your own card', () => {
  it('hides Send DM and Block', () => {
    const actions = mkEl(), divider = mkEl();
    els['profile-card'] = mkEl({ querySelector: (s) => (s === '.profile-actions' ? actions : s === '.profile-divider' ? divider : null) });
    const p = createProfile({ getSocket: () => null, showToast() {}, getUserPresence: () => ({}), getMessageMap: () => ({}), isSelf: (w) => w === 'did:key:zMe' });
    p.showProfileCard('did:key:zMe', 'Me', 10, 10);
    expect(actions.hidden).toBe(true);
    p.showProfileCard('did:key:zYou', 'You', 10, 10);
    expect(actions.hidden).toBe(false);
    expect(divider.hidden).toBe(false);
  });
});

describe('Add friend entry points', () => {
  it('passes the selected member to the contact flow after closing the profile', () => {
    const addFriend = vi.fn();
    const { profile } = make({ addFriend });
    profile.state.profileCardActive = 'https://bob.example/#me';
    profile.profileCardAddFriend();
    expect(addFriend).toHaveBeenCalledWith('https://bob.example/#me');
    expect(profile.state.profileCardActive).toBe(null);
  });
  it.each(['self', 'blocked', 'known'])('prevents adding a %s identity and reflects that state', kind => {
    const addFriend = vi.fn();
    const { profile } = make({ addFriend, isSelf: () => kind === 'self',
      isBlocked: () => kind === 'blocked', isContact: () => kind === 'known' });
    const button = mkEl();
    profile.updateFriendAction(button, 'https://bob.example/#me');
    expect(button.hidden).toBe(kind === 'self');
    expect(button.disabled).toBe(kind !== 'self');
    if (kind === 'known') expect(button.textContent).toBe('contact.inContacts');
    profile.state.profileCardActive = 'https://bob.example/#me';
    profile.profileCardAddFriend();
    expect(addFriend).not.toHaveBeenCalled();
  });
  it('restores an enabled Add friend option when the next person is unknown', () => {
    const { profile } = make({ isContact: id => id === 'known' });
    const button = mkEl();
    profile.updateFriendAction(button, 'known');
    expect(button.disabled).toBe(true);
    profile.updateFriendAction(button, 'new');
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe('btn.addFriend');
  });
});


describe('contact profile request ownership', () => {
  const flush = async () => { for (let n = 0; n < 6; n++) await Promise.resolve(); };
  it('keeps the newest response for repeated opens of the same DID', async () => {
    const requests = []; global.fetch = vi.fn(() => new Promise(resolve => requests.push(resolve)));
    const { profile } = make(); profile.showContactProfile('bob', 'First'); profile.showContactProfile('bob', 'Second');
    requests[1]({ ok: true, json: async () => ({ did: 'bob', display_name: 'New' }) }); await flush();
    requests[0]({ ok: true, json: async () => ({ did: 'bob', display_name: 'Old' }) }); await flush();
    expect(els['contact-profile-name'].textContent).toBe('New');
  });
  it.each(['account', 'socket', 'close'])('rejects a late response after %s replacement', async kind => {
    let resolve, scope = 'alice'; global.fetch = vi.fn(() => new Promise(r => { resolve = r; }));
    const options = { getScope: () => scope }; const { profile } = make(options);
    profile.showContactProfile('bob', 'Visible');
    if (kind === 'account') scope = 'carol';
    if (kind === 'socket') options.socket = { readyState: 1, send: vi.fn() };
    if (kind === 'close') profile.closeContactProfile();
    resolve({ ok: true, json: async () => ({ did: 'bob', display_name: 'Late' }) }); await flush();
    expect(els['contact-profile-name'].textContent).not.toBe('Late');
  });
  it('uses presence received while the profile request was pending', async () => {
    let resolve; global.fetch = vi.fn(() => new Promise(r => { resolve = r; }));
    const userPresence = { bob: { status: 'away' } }; const { profile } = make({ userPresence });
    profile.showContactProfile('bob', 'Bob'); userPresence.bob = { status: 'online', status_message: 'Here' };
    resolve({ ok: true, json: async () => ({ did: 'bob', status: 'offline' }) }); await flush();
    expect(els['contact-profile-status'].innerHTML).toContain('online');
    expect(els['contact-profile-status-msg'].textContent).toBe('Here');
  });
});

describe('profile card anchoring via message avatar delegation', () => {
  it('uses pointer coordinates on mouse click and anchors to the button rect on keyboard activation', () => {
    const feedListeners = {};
    const docListeners = [];
    const feed = { addEventListener: (type, fn) => { feedListeners[type] = fn; } };
    global.document = {
      getElementById: (id) => (id === 'message-feed' ? feed : null),
      addEventListener: (type, fn) => { docListeners.push([type, fn]); },
    };
    const showProfileCard = vi.fn();
    setupDelegatedHandlers({
      showProfileCard,
      makeListNavigable() {},
      t: k => k,
    });
    const avatarBtn = {
      dataset: { msgAction: 'profile', webid: 'did:key:zBob', name: 'Bob' },
      getBoundingClientRect: () => ({ left: 120, bottom: 240, right: 160, top: 200 }),
      closest: (sel) => (sel === '[data-msg-action]' ? avatarBtn : null),
    };

    // Mouse click carries pointer coordinates.
    feedListeners.click({ target: avatarBtn, clientX: 135, clientY: 215, stopPropagation: vi.fn() });
    expect(showProfileCard).toHaveBeenLastCalledWith('did:key:zBob', 'Bob', 135, 215);

    // Keyboard activation emits clientX=0, clientY=0: anchor to the avatar button rect.
    feedListeners.click({ target: avatarBtn, clientX: 0, clientY: 0, stopPropagation: vi.fn() });
    expect(showProfileCard).toHaveBeenLastCalledWith('did:key:zBob', 'Bob', 120, 240);
  });
});
