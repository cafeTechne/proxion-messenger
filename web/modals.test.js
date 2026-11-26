import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createModals, forwardTargets, searchAction, canForwardExisting } from './modals.js';

describe('forwardTargets', () => {
  const ctl = (id, name) => ({
    dataset: { roomId: id },
    closest: () => (name ? { getAttribute: () => name } : null),
  });
  it('labels each room by its sidebar name, not the raw id', () => {
    const doc = { querySelectorAll: () => [ctl('room-a11435c9f740', 'general'), ctl('room-2', 'random')] };
    expect(forwardTargets(doc)).toEqual([
      { id: 'room-a11435c9f740', name: 'general' },
      { id: 'room-2', name: 'random' },
    ]);
  });
  it('falls back to the id when no named row is found, and lists each room once', () => {
    const doc = { querySelectorAll: () => [ctl('room-x', null), ctl('room-x', 'dup')] };
    expect(forwardTargets(doc)).toEqual([{ id: 'room-x', name: 'room-x' }]);
  });
});

let els;
function mkEl(over = {}) {
  const children = [];
  return {
    style: {}, innerHTML: '', textContent: '', className: '', id: '',
    dataset: {}, _children: children,
    appendChild: (c) => children.push(c),
    addEventListener(type, handler) { this[type] = handler; }, remove() {}, setAttribute() {}, focus() {},
    querySelector: () => mkEl(), querySelectorAll: () => [],
    ...over,
  };
}
beforeEach(() => {
  els = {};
  global.document = {
    getElementById: (id) => (els[id] ||= mkEl()),
    createElement: () => mkEl(),
    querySelectorAll: () => [],
    body: { appendChild() {} },
  };
});

function make(over = {}) {
  const sent = [];
  const sendCmdCalls = [];
  const socket = { readyState: 1, send: (s) => sent.push(JSON.parse(s)) };
  const modals = createModals({
    getSocket: () => (over.socket === undefined ? socket : over.socket),
    getActiveView: () => (over.activeView === undefined ? { type: 'local_room', id: 'room-1' } : over.activeView),
    sendCmd: (cmd, payload) => sendCmdCalls.push({ cmd, payload }),
    showToast: () => {},
    getMessageContent: over.getMessageContent,
    getMediaForwardTargets: over.getMediaForwardTargets,
    forwardMedia: over.forwardMedia,
    canForward: over.canForward,
    prepareForward: over.prepareForward,
    getScope: over.getScope,
    renderMessage: over.renderMessage ?? (() => {}),
  });
  return { modals, sent, sendCmdCalls };
}

describe('openForwardModal', () => {
  const manifest = '[proxion-dm-attachment:v1]' + JSON.stringify({ v: 1, id: '12345678-1234-4123-8123-123456789abc',
    name: 'secret.txt', mime: 'text/plain', size: 1, kind: 'file', chunks: 1,
    key: 'A'.repeat(43), iv: 'B'.repeat(16), sha256: 'c'.repeat(64) });
  it('uses private DM destinations and locks selection while preparing a copy', async () => {
    let finish;
    const forwardMedia = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const destination = { id: 'dm-carol', name: 'Carol' };
    const { modals, sent } = make({ getMessageContent: () => manifest,
      getMediaForwardTargets: () => [destination], forwardMedia });
    modals.openForwardModal('source');
    const item = els['forward-thread-list']._children[0];
    const pending = item.click(); await item.click();
    expect(item.disabled).toBe(true); expect(forwardMedia).toHaveBeenCalledTimes(1);
    expect(forwardMedia.mock.calls[0].slice(0, 2)).toEqual(['source', destination]);
    finish(true); await pending;
    expect(els['forward-modal'].style.display).toBe('none'); expect(sent).toEqual([]);
  });
  it('does not let a late forwarding result close a reopened picker', async () => {
    let finish;
    const { modals, sent } = make({ getMessageContent: () => manifest,
      getMediaForwardTargets: () => [{ id: 'dm', name: 'DM' }],
      forwardMedia: () => new Promise(resolve => { finish = resolve; }) });
    modals.openForwardModal('source');
    const pending = els['forward-thread-list']._children[0].click();
    modals.openForwardModal('new-source'); finish(true); await pending;
    expect(els['forward-modal'].style.display).toBe('flex'); expect(sent).toEqual([]);
  });
  it('invalidates private preparation on cancel and permits retry after a source failure', async () => {
    let isCurrent;
    const forwardMedia = vi.fn(async (_, __, current) => { isCurrent = current; return false; });
    const { modals, sent } = make({ getMessageContent: () => manifest,
      getMediaForwardTargets: () => [{ id: 'dm', name: 'DM' }], forwardMedia });
    modals.openForwardModal('source');
    const item = els['forward-thread-list']._children[0]; await item.click();
    expect(item.disabled).toBe(false); expect(els['forward-modal'].style.display).toBe('flex');
    expect(isCurrent()).toBe(true); els['forward-modal'].style.display = 'none';
    expect(isCurrent()).toBe(false); expect(sent).toEqual([]);
  });
  it('refuses malformed private manifests instead of using plaintext forwarding', () => {
    const { modals, sent } = make({ getMessageContent: () => '[proxion-dm-attachment:v1]{"key":"private"}' });
    modals.openForwardModal('invalid'); expect(sent).toEqual([]);
    expect(modals.state.forwardingMsgId).toBe(null);
  });
  it('does not forward an encrypted attachment manifest through the plaintext gateway command', () => {
    const manifest = '[proxion-dm-attachment:v1]' + JSON.stringify({ v: 1, id: '12345678-1234-4123-8123-123456789abc',
      name: 'secret.txt', mime: 'text/plain', size: 1, kind: 'file', chunks: 1,
      key: 'A'.repeat(43), iv: 'B'.repeat(16), sha256: 'c'.repeat(64) });
    const { modals, sent } = make({ getMessageContent: () => manifest });
    modals.openForwardModal('private-file');
    expect(modals.state.forwardingMsgId).toBe(null);
    expect(els['forward-modal']).toBeUndefined();
    expect(sent).toEqual([]);
  });
  it('records the message id and opens the modal', () => {
    const { modals } = make();
    modals.openForwardModal('m1');
    expect(modals.state.forwardingMsgId).toBe('m1');
    expect(els['forward-modal'].style.display).toBe('flex');
  });
  it('shows an empty-state when there are no rooms', () => {
    const { modals } = make();
    modals.openForwardModal('m1');
    expect(els['forward-thread-list'].innerHTML).toContain('modal.noRoomsToForward');
  });
});

describe('openSchedulePicker', () => {
  it('toggles the picker open then closed', () => {
    const { modals } = make();
    els['schedule-picker'] = mkEl({ style: { display: 'none' } });
    modals.openSchedulePicker();
    expect(els['schedule-picker'].style.display).toBe('flex');
    modals.openSchedulePicker();
    expect(els['schedule-picker'].style.display).toBe('none');
  });
  it('asks for the pending scheduled messages on open', () => {
    const { modals, sent } = make();
    els['schedule-picker'] = mkEl({ style: { display: 'none' } });
    modals.openSchedulePicker();
    expect(sent).toContainEqual({ cmd: 'list_scheduled' });
  });
});

describe('openIntegrationsPanel', () => {
  it('requests the webhook list for the active thread', () => {
    const { modals, sent } = make({ activeView: { type: 'local_room', id: 'room-1' } });
    modals.openIntegrationsPanel();
    expect(sent).toContainEqual({ cmd: 'list_webhooks', thread_id: 'room-1' });
  });
  it('is a no-op without an active view', () => {
    const { modals, sent } = make({ activeView: null });
    modals.openIntegrationsPanel();
    expect(sent).toHaveLength(0);
  });
});

describe('searchAction', () => {
  it('closes on an empty box', () => {
    expect(searchAction('   ', true).kind).toBe('close');
  });
  it('asks for more text under 3 characters', () => {
    expect(searchAction('hi', true).kind).toBe('short');
  });
  it('reports offline instead of sending into a closed socket', () => {
    expect(searchAction('hello', false).kind).toBe('offline');
  });
  it('searches with the trimmed query', () => {
    expect(searchAction('  hello ', true)).toEqual({ kind: 'search', query: 'hello' });
  });
});

describe('search panel', () => {
  // A small fake DOM: enough structure for the panel to be inserted before the
  // feed, found again by id, and queried for its title and list.
  function fakeEl(tag) {
    const el = {
      tagName: tag, style: {}, hidden: false, children: [], attrs: {}, listeners: {},
      innerHTML: '', textContent: '', className: '', id: '', value: '', scrollTop: 0, type: '',
      setAttribute(k, v) { el.attrs[k] = v; },
      addEventListener(ev, fn) { el.listeners[ev] = fn; },
      appendChild(c) { el.children.push(c); c.parentNode = el; },
      insertBefore(c) { el.children.unshift(c); c.parentNode = el; },
      focus() { el.focused = true; },
      querySelector(sel) {
        if (!el._parts) {
          el._parts = {
            '#search-panel-title': fakeEl('h2'),
            '[data-search-close]': fakeEl('button'),
            '[data-search-results]': fakeEl('ul'),
          };
        }
        return el._parts[sel] || null;
      },
    };
    return el;
  }
  let dom, sent, opened;
  beforeEach(() => {
    vi.useFakeTimers();
    const main = fakeEl('main');
    dom = { 'message-feed': fakeEl('div'), 'search-input': fakeEl('input'), 'search-hint': fakeEl('p') };
    main.appendChild(dom['message-feed']);
    global.document = {
      getElementById: (id) => dom[id] || null,
      createElement: (tag) => {
        const el = fakeEl(tag);
        // Register the panel by id once main assigns it.
        return new Proxy(el, { set(t, k, v) { t[k] = v; if (k === 'id' && v) dom[v] = el; return true; } });
      },
      body: { appendChild() {} },
    };
    sent = []; opened = [];
  });
  afterEach(() => vi.useRealTimers());

  function mk(online = true, over = {}) {
    const socket = { readyState: online ? 1 : 3, send: (s) => sent.push(JSON.parse(s)) };
    return createModals({
      getSocket: () => socket, getActiveView: () => null, sendCmd() {}, showToast() {},
      openSearchResult: (thread, msg) => opened.push([thread, msg]), ...over,
    });
  }

  it('hides the feed without clearing it and titles the panel with the query', () => {
    const m = mk();
    dom['message-feed'].innerHTML = '<div>conversation</div>';
    dom['message-feed'].scrollTop = 420;
    dom['search-input'].value = 'hello';
    m.renderSearchResults({ query: 'hello', results: [{ message_id: 'm1', thread_id: 'r1', content: 'hello there' }] });
    expect(dom['search-panel'].hidden).toBe(false);
    expect(dom['message-feed'].style.display).toBe('none');
    expect(dom['message-feed'].innerHTML).toBe('<div>conversation</div>');
    expect(dom['search-panel'].querySelector('#search-panel-title').textContent).toBe('search.resultsFor');
    expect(dom['search-panel'].querySelector('[data-search-results]').children).toHaveLength(1);
  });

  it('says DM search is limited when DM history is off', () => {
    const m = mk();
    dom['search-input'].value = 'zzz';
    m.renderSearchResults({ query: 'zzz', results: [], dm_history_off: true });
    const html = dom['search-panel'].querySelector('[data-search-results]').innerHTML;
    expect(html).toContain('search.noMatches');
    expect(html).toContain('search.dmHistoryOff');
    dom['search-input'].value = 'hello';
    m.renderSearchResults({ query: 'hello', results: [{ message_id: 'm1', thread_id: 'r1', content: 'hello' }] });
    expect(dom['search-panel'].querySelector('[data-search-results]').innerHTML).not.toContain('search.dmHistoryOff');
  });

  it('shows the no-match notice inside the panel', () => {
    const m = mk();
    dom['search-input'].value = 'zzz';
    m.renderSearchResults({ query: 'zzz', results: [] });
    expect(dom['search-panel'].querySelector('[data-search-results]').innerHTML).toContain('search.noMatches');
  });

  it('closing restores the feed and its scroll position, and clears the box', () => {
    const m = mk();
    dom['message-feed'].scrollTop = 420;
    dom['search-input'].value = 'hello';
    m.renderSearchResults({ query: 'hello', results: [] });
    dom['message-feed'].scrollTop = 0;
    expect(m.closeSearch({ focusInput: true })).toBe(true);
    expect(dom['search-panel'].hidden).toBe(true);
    expect(dom['message-feed'].style.display).toBe('');
    expect(dom['message-feed'].scrollTop).toBe(420);
    expect(dom['search-input'].value).toBe('');
    expect(dom['search-input'].focused).toBe(true);
    expect(m.closeSearch()).toBe(false);
  });

  it('the close button closes the panel', () => {
    const m = mk();
    dom['search-input'].value = 'hello';
    m.renderSearchResults({ query: 'hello', results: [] });
    dom['search-panel'].querySelector('[data-search-close]').listeners.click();
    expect(m.isSearchOpen()).toBe(false);
  });

  it('clearing the input closes the panel', () => {
    const m = mk();
    dom['search-input'].value = 'hello';
    m.renderSearchResults({ query: 'hello', results: [] });
    m.onSearchInput('');
    expect(m.isSearchOpen()).toBe(false);
    expect(dom['message-feed'].style.display).toBe('');
  });

  it('ignores a late reply for a query the box no longer holds', () => {
    const m = mk();
    dom['search-input'].value = '';
    m.renderSearchResults({ query: 'hello', results: [] });
    expect(dom['search-panel']).toBeUndefined();
  });

  it('explains short queries and offline search instead of doing nothing', () => {
    mk().onSearchInput('hi');
    expect(dom['search-hint'].textContent).toBe('search.tooShort');
    mk(false).onSearchInput('hello');
    expect(dom['search-hint'].textContent).toBe('search.offline');
    vi.runAllTimers();
    expect(sent).toHaveLength(0);
  });

  it('sends the search after the debounce when online', () => {
    const m = mk();
    m.onSearchInput(' hello ');
    expect(sent).toHaveLength(0);
    vi.advanceTimersByTime(500);
    expect(sent).toEqual([{ cmd: 'search', query: 'hello' }]);
    expect(dom['search-hint'].textContent).toBe('');
  });

  it('labels local search scope and explains failures without claiming there were no matches', () => {
    const m = mk();
    dom['search-input'].value = 'hello';
    m.renderSearchResults({ query: 'hello', results: [], local_scope: true });
    let html = dom['search-panel'].querySelector('[data-search-results]').innerHTML;
    expect(html).toContain('search.localScope');
    expect(html).toContain('search.noMatches');
    m.renderSearchResults({ query: 'hello', results: [], local_scope: true, error: 'pod_operation_failed' });
    html = dom['search-panel'].querySelector('[data-search-results]').innerHTML;
    expect(html).toContain('search.failed');
    expect(html).toContain('search.localScope');
    expect(html).not.toContain('search.noMatches');
  });

  it('clicking a result closes the panel and opens the message', () => {
    const m = mk();
    dom['search-input'].value = 'hello';
    m.renderSearchResults({ query: 'hello', results: [{ message_id: 'm1', thread_id: 'r1', content: 'hello' }] });
    const li = dom['search-panel'].querySelector('[data-search-results]').children[0];
    li.children[0].listeners.click();
    expect(m.isSearchOpen()).toBe(false);
    expect(opened).toEqual([['r1', 'm1']]);
  });
  it('searches retained local history offline without issuing a gateway command', async () => {
    const localSearch = vi.fn(async query => ({ query, local_scope: true, results: [{ thread_id: 'dm-a', message_id: 'native:file', content: 'cached hello' }] }));
    const m = mk(false, { localSearch }); dom['search-input'].value = 'hello'; m.onSearchInput('hello');
    await vi.advanceTimersByTimeAsync(500);
    expect(localSearch).toHaveBeenCalledWith('hello', expect.any(Function)); expect(sent).toEqual([]);
    expect(dom['search-panel'].querySelector('[data-search-results]').children).toHaveLength(1);
  });
  it('does not render offline search after an account switch or a closed query', async () => {
    let account = 'a', finish; const pending = new Promise(resolve => { finish = resolve; });
    const m = mk(false, { getScope: () => account, localSearch: () => pending });
    dom['search-input'].value = 'hello'; m.onSearchInput('hello'); await vi.advanceTimersByTimeAsync(500);
    account = 'b'; m.closeSearch(); finish({ query: 'hello', results: [{ thread_id: 'old', message_id: 'private', content: 'private' }] });
    await Promise.resolve(); await Promise.resolve(); expect(dom['search-panel']).toBeUndefined();
  });
  it('refuses an old-account search button while preserving complete reference metadata for current results', () => {
    let account = 'a'; const navigate = vi.fn(), m = mk(true, { getScope: () => account, openSearchResult: navigate });
    dom['search-input'].value = 'hello'; const result = { thread_id: 'a', message_id: 'm', content: 'hello', timestamp: '2026-11-26T00:00:00.000Z' };
    m.renderSearchResults({ query: 'hello', results: [result] });
    const button = dom['search-panel'].querySelector('[data-search-results]').children[0].children[0];
    button.listeners.click(); expect(navigate).toHaveBeenCalledWith('a', 'm', result);
    account = 'b'; button.listeners.click(); expect(navigate).toHaveBeenCalledOnce();
  });

});


it('does not open or send an unsupported Forward operation', () => {
  const h = make({ canForward: () => false }); h.modals.openForwardModal('native:source:file');
  expect(els['forward-modal']).toBeUndefined(); expect(h.sent).toEqual([]);
});
it('keeps unsupported file and pod-text routes unavailable while preserving gateway text', () => {
  const view = { id: 'thread', type: 'dm' }, message = { message_id: 'text', thread_id: 'thread', content: 'hello' };
  expect(canForwardExisting(message, { view })).toBe(true);
  for (const patched of [{ ...message, file: { filename: 'file.txt' } }, { ...message, message_id: 'native:actor:id' },
    { ...message, deleted: true }, { ...message, thread_id: 'other' }]) expect(canForwardExisting(patched, { view })).toBe(false);
  expect(canForwardExisting(message, { view, podDm: true })).toBe(false);
  expect(canForwardExisting(message, { view, podRoom: true })).toBe(false);
});


it('uses a scoped copy selection instead of the raw gateway forward command and locks double activation', async () => {
  let finish;
  const send = vi.fn(() => new Promise(resolve => { finish = resolve; }));
  const h = make({ prepareForward: () => ({ targets: [{ id: 'carol', name: 'Carol', label: 'Private chat: Carol' }], send }) });
  h.modals.openForwardModal('source');
  const item = els['forward-thread-list']._children[0]; expect(item.textContent).toBe('Private chat: Carol');
  const task = item.click(); await item.click(); expect(send).toHaveBeenCalledTimes(1); expect(h.sent).toEqual([]);
  finish({ queued: true, navigated: true }); await task;
  expect(els['forward-modal'].style.display).toBe('none');
});
it('does not fall back to gateway forwarding when scoped source classification refuses', () => {
  const h = make({ prepareForward: () => null }); h.modals.openForwardModal('unavailable');
  expect(els['forward-modal']).toBeUndefined(); expect(h.sent).toEqual([]);
});
it('does not overwrite a replacement-account modal when its old copy operation finishes late', async () => {
  let scope = 'alice', finish;
  const h = make({ getScope: () => scope, prepareForward: () => ({ targets: [{ id: 'carol', name: 'Carol' }],
    send: () => new Promise(resolve => { finish = resolve; }) }) });
  h.modals.openForwardModal('source'); const task = els['forward-thread-list']._children[0].click();
  scope = 'eve'; els['forward-modal'].style.display = 'new-account';
  finish({ queued: true, navigated: true }); await task;
  expect(els['forward-modal'].style.display).toBe('new-account');
});
