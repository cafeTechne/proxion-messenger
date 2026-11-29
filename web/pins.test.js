import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createPins } from './pins.js';

beforeEach(() => {
  const mkEl = () => ({ style: {}, innerHTML: '', appendChild() {}, scrollIntoView() {} });
  const els = {};
  global.document = {
    getElementById: (id) => (els[id] ||= mkEl()),
    createElement: () => mkEl(),
  };
  global.setTimeout = (fn) => fn && 0;
});

function make(over = {}) {
  const sent = [];
  const socket = { readyState: 1, send: (s) => sent.push(JSON.parse(s)) };
  const pins = createPins({
    getSocket: () => (over.socket === undefined ? socket : over.socket),
    getActiveView: () => (over.activeView === undefined ? { type: 'local_room', id: 'room-1' } : over.activeView),
    getMessages: () => over.messages || [],
    readPins: over.readPins, readExtraPins: over.readExtraPins, navigateReference: over.navigateReference, savePin: over.savePin, watchPins: over.watchPins,
    canManage: over.canManage, canRead: over.canRead, getSessionId: over.getSessionId,
    onSaved: over.onSaved, onSaveFailed: over.onSaveFailed, onUnavailable: over.onUnavailable,
    setTimer: over.setTimer || (() => 1), clearTimer: over.clearTimer || (() => {}),
  });
  return { pins, sent };
}

describe('pinMsg', () => {
  it('sends pin_message with a room: thread id', () => {
    const { pins, sent } = make({ activeView: { type: 'local_room', id: 'room-1' } });
    pins.pinMsg('m1');
    expect(sent).toContainEqual({ cmd: 'pin_message', message_id: 'm1', thread_id: 'room:room-1' });
  });
  it('uses a dm: thread id for DM views', () => {
    const { pins, sent } = make({ activeView: { type: 'local_dm', id: 'cert-9' } });
    pins.pinMsg('m1');
    expect(sent).toContainEqual({ cmd: 'pin_message', message_id: 'm1', thread_id: 'dm:cert-9' });
  });
  it('is a no-op without a socket', () => {
    const { pins, sent } = make({ socket: null });
    pins.pinMsg('m1');
    expect(sent).toHaveLength(0);
  });
});

describe('showPinPanel', () => {
  it('requests pins and opens the panel', () => {
    const { pins, sent } = make({ activeView: { type: 'local_room', id: 'room-1' } });
    pins.showPinPanel();
    expect(sent).toContainEqual({ cmd: 'get_pins', thread_id: 'room:room-1' });
    expect(document.getElementById('pin-panel').style.display).toBe('block');
  });
});

describe('unpinMsg', () => {
  it('sends unpin_message with the given thread id', () => {
    const { pins, sent } = make();
    pins.unpinMsg('m1', 'room:room-1');
    expect(sent).toContainEqual({ cmd: 'unpin_message', message_id: 'm1', thread_id: 'room:room-1' });
  });
});

describe('renderPins', () => {
  it('shows the undecryptable notice for a sealed DM pin, never its text', () => {
    const { pins } = make({ activeView: { type: 'local_dm', id: 'cert-9' } });
    const appended = [];
    document.getElementById('pin-list').appendChild = (el) => appended.push(el);
    pins.renderPins([{ message_id: 'm1', pinned_by: 'x', content: '[could not decrypt]' }]);
    expect(appended[0].innerHTML).toContain('e2e.undecryptable');
    expect(appended[0].innerHTML).not.toContain('[could not decrypt]');
  });
  it('shows an empty-state message when there are no pins', () => {
    const { pins } = make();
    pins.renderPins([]);
    expect(document.getElementById('pin-list').innerHTML).toContain('pin.noneP');
    expect(document.getElementById('pin-list').innerHTML).toContain('pin.noneHint');
  });
  it('renders a row per pin', () => {
    const { pins } = make();
    const appended = [];
    document.getElementById('pin-list').appendChild = (el) => appended.push(el);
    pins.renderPins([
      { message_id: 'm1', pinned_by: 'Bob', content: 'hello' },
      { message_id: 'm2', pinned_by: 'Carol', content: 'world' },
    ]);
    expect(appended).toHaveLength(2);
  });
  it('names the pinned message author (escaped), not the raw pinner id', () => {
    const { pins } = make({ messages: [
      { message_id: 'm1', from_webid: 'did:key:z6MkAAAAAbcdef', from_display_name: '<b>Sam</b>' },
    ] });
    const appended = [];
    document.getElementById('pin-list').appendChild = (el) => appended.push(el);
    pins.renderPins([{ message_id: 'm1', pinned_by: 'did:key:z6MkPINNER', content: 'ok' }]);
    const html = appended[0].innerHTML;
    expect(html).toContain('&lt;b&gt;Sam&lt;/b&gt;');
    expect(html).not.toContain('<b>Sam');
    expect(html).not.toContain('z6MkPINNER');
  });
  it('omits the author line when the message is not loaded', () => {
    const { pins } = make();
    const appended = [];
    document.getElementById('pin-list').appendChild = (el) => appended.push(el);
    pins.renderPins([{ message_id: 'm9', pinned_by: '<svg/onload=alert(1)>', content: 'ok' }]);
    const html = appended[0].innerHTML;
    expect(html).not.toContain('ref-row__meta');
    expect(html).not.toContain('<svg');
  });
  it('escapes a malicious pin content preview', () => {
    const { pins } = make();
    const appended = [];
    document.getElementById('pin-list').appendChild = (el) => appended.push(el);
    pins.renderPins([
      { message_id: 'm1', pinned_by: 'Bob', content: '<img src=x onerror=alert(1)>' },
    ]);
    const html = appended[0].innerHTML;
    expect(html).not.toContain('<img src=x onerror=alert(1)>');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });
  it('escapes a malicious message_id so it cannot break out of the button attributes', () => {
    const { pins } = make();
    const appended = [];
    document.getElementById('pin-list').appendChild = (el) => appended.push(el);
    pins.renderPins([
      { message_id: '"><img src=x onerror=alert(1)>', pinned_by: 'Bob', content: 'ok' },
    ]);
    const html = appended[0].innerHTML;
    // message_id is client-supplied and stored verbatim; the attribute-breakout
    // sequence must not survive into the data-msg-id attributes.
    expect(html).not.toContain('"><img src=x onerror=alert(1)>');
    expect(html).toContain('data-msg-id="&quot;&gt;&lt;img');
  });
});

describe('offline pins are queued, not dropped', () => {
  it('pin and unpin go to the queueing send without a socket', () => {
    const queued = [];
    const pins = createPins({
      getSocket: () => null,
      getActiveView: () => ({ type: 'local_room', id: 'room-1' }),
      send: (p) => queued.push(p),
    });
    pins.pinMsg('m1');
    pins.unpinMsg('m1', 'room:room-1');
    expect(queued).toEqual([
      { cmd: 'pin_message', message_id: 'm1', thread_id: 'room:room-1' },
      { cmd: 'unpin_message', message_id: 'm1', thread_id: 'room:room-1' },
    ]);
  });
});


describe('confirmed pod pin panel', () => {
  it('keeps failed pin changes retryable without sending gateway commands', async () => {
    const savePin = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true });
    const onSaved = vi.fn(), onSaveFailed = vi.fn();
    const h = make({ savePin, onSaved, onSaveFailed });
    await h.pins.pinMsg('m1');
    expect(onSaved).not.toHaveBeenCalled(); expect(onSaveFailed).toHaveBeenCalledOnce();
    await h.pins.pinMsg('m1');
    expect(onSaved).toHaveBeenCalledWith(true);
    expect(h.sent).toEqual([]);
    expect(savePin).toHaveBeenCalledTimes(2);
  });
  it('renders member pins without an unpin control and refuses direct mutations', async () => {
    const canManage = () => false, savePin = vi.fn(), onUnavailable = vi.fn();
    const h = make({ canManage, savePin, onUnavailable });
    const children = [];
    global.document.getElementById('pin-list').appendChild = row => children.push(row);
    h.pins.renderPins([{ message_id: 'm1', content: 'Pinned', pin_id: 'p1' }]);
    expect(children[0].innerHTML).not.toContain('data-pin-action="unpin"');
    h.pins.pinMsg('m1'); h.pins.unpinMsg('m1', 'room:room-1');
    expect(savePin).not.toHaveBeenCalled(); expect(onUnavailable).toHaveBeenCalledTimes(2);
  });
  it('loads pins asynchronously and releases the watch and backstop on close', async () => {
    const readPins = vi.fn(async () => ({ ok: true, pins: [{ message_id: 'old', content: 'Old pin' }] }));
    const unwatch = vi.fn(), watchPins = vi.fn(() => unwatch), clearTimer = vi.fn();
    const h = make({ readPins, watchPins, clearTimer });
    const rows = []; global.document.getElementById('pin-list').appendChild = row => rows.push(row);
    await h.pins.showPinPanel();
    expect(rows[0].innerHTML).toContain('Old pin'); expect(h.sent).toEqual([]);
    h.pins.closePinPanel();
    expect(unwatch).toHaveBeenCalledOnce(); expect(clearTimer).toHaveBeenCalledWith(1);
    expect(global.document.getElementById('pin-panel').style.display).toBe('none');
  });
  it('discards stale loads after closing or replacing the account session', async () => {
    let finish, session = 1;
    const readPins = () => new Promise(resolve => { finish = resolve; });
    const h = make({ readPins, getSessionId: () => session });
    const append = vi.fn(); global.document.getElementById('pin-list').appendChild = append;
    const old = h.pins.showPinPanel(); h.pins.closePinPanel();
    finish({ ok: true, pins: [{ message_id: 'old', content: 'Old account' }] }); await old;
    expect(append).not.toHaveBeenCalled();
    const next = h.pins.showPinPanel(); session++;
    finish({ ok: true, pins: [{ message_id: 'old', content: 'Old account' }] }); await next;
    expect(append).not.toHaveBeenCalled();
    h.pins.closePinPanel();
  });
  it('shows a retry button on failed reads and then loads fresh data', async () => {
    const readPins = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true, pins: [{ message_id: 'm1', content: 'Loaded after retry' }] });
    const h = make({ readPins });
    const rows = []; global.document.getElementById('pin-list').appendChild = row => rows.push(row);
    await h.pins.showPinPanel();
    expect(rows[0].textContent).toBe('btn.retry');
    await rows[0].onclick();
    expect(rows[1].innerHTML).toContain('Loaded after retry');
    h.pins.closePinPanel();
  });
});


describe('native DM pin thread identity', () => {
  it.each(['dm', 'local_dm'])('keeps unpin in the %s conversation', type => {
    const h = make({ activeView: { type, id: 'cert-9' } });
    const rows = []; global.document.getElementById('pin-list').appendChild = row => rows.push(row);
    h.pins.renderPins([{ message_id: 'm1', content: 'Pinned DM' }]);
    expect(rows[0].innerHTML).toContain('data-thread-id="dm:cert-9"');
  });
});

describe('local native pins alongside ordinary pins', () => {
    it('renders local references offline and merges later ordinary server pins', async () => {
        const children = [], readExtraPins = vi.fn(async () => ({ ok: true, pins: [{ message_id: 'native:did:key:alice:file', content: 'local file' }] }));
        const h = make({ activeView: { type: 'dm', id: 'thread' }, socket: null, readExtraPins });
        document.getElementById('pin-list').appendChild = row => children.push(row);
        await h.pins.showPinPanel(); expect(children.at(-1).innerHTML).toContain('local file');
        await h.pins.renderPins([{ message_id: 'text', content: 'ordinary text' }]);
        expect(children.slice(-2).map(row => row.innerHTML).join('')).toContain('ordinary text');
        expect(children.at(-1).innerHTML).toContain('local file');
    });
    it('discards a local pin read after closing the panel or changing accounts', async () => {
        let resolve, session = 'a'; const children = [];
        const h = make({ readExtraPins: () => new Promise(done => { resolve = done; }), getSessionId: () => session });
        document.getElementById('pin-list').appendChild = row => children.push(row);
        const task = h.pins.showPinPanel(); session = 'b'; h.pins.closePinPanel(); resolve({ ok: true, pins: [{ message_id: 'native:file', content: 'private' }] });
        await task; expect(children).toEqual([]);
    });
    it('refreshes ordinary gateway pins when an open mixed panel is explicitly shown again', async () => {
        const h = make({ activeView: { type: 'dm', id: 'thread' }, readExtraPins: async () => ({ ok: true, pins: [] }) });
        await h.pins.showPinPanel(); await h.pins.showPinPanel();
        expect(h.sent).toEqual([{ cmd: 'get_pins', thread_id: 'dm:thread' }, { cmd: 'get_pins', thread_id: 'dm:thread' }]);
    });

});

describe('shared pin reference navigation', () => {
    it('passes the authenticated room target and timestamp to the shared navigator', async () => {
        const navigateReference = vi.fn(async () => true), h = make({ navigateReference });
        h.pins.renderPins([{ message_id: 'm', target: 'https://pod.example/room/2026/11/26/chat.ttl#m', message: { timestamp: '2026-11-26T00:00:00.000Z' } }]);
        await h.pins.jumpToMsg('m');
        expect(navigateReference).toHaveBeenCalledWith({ thread_id: 'room-1', thread_type: 'local_room', message_id: 'm',
            timestamp: '2026-11-26T00:00:00.000Z', reference_target: 'https://pod.example/room/2026/11/26/chat.ttl#m' });
    });
});


describe('pin failure admission and access', () => {
  it('turns a synchronous read failure into a retryable panel error', async () => {
    const readPins = vi.fn().mockImplementationOnce(() => { throw Error('offline'); }).mockResolvedValue({ ok: true, pins: [] });
    const { pins, sent } = make({ readPins }); const rows = [];
    document.getElementById('pin-list').appendChild = row => rows.push(row);
    await pins.showPinPanel(); expect(rows[0].textContent).toBe('btn.retry');
    await rows[0].onclick(); expect(document.getElementById('pin-list').innerHTML).toContain('pin.noneP');
    expect(sent).toEqual([]); pins.closePinPanel();
  });
  it('reports a synchronous save failure without falling through to gateway commands', async () => {
    const onSaveFailed = vi.fn(); const { pins, sent } = make({ onSaveFailed, savePin: () => { throw Error('offline'); } });
    await pins.pinMsg('one'); expect(onSaveFailed).toHaveBeenCalledOnce(); expect(sent).toEqual([]);
  });
  it('closes and cleans up when access is revoked during a read', async () => {
    let resolve, allowed = true; const unwatch = vi.fn(), clearTimer = vi.fn();
    const { pins } = make({ readPins: () => new Promise(r => { resolve = r; }), canRead: () => allowed, watchPins: () => unwatch, clearTimer });
    const done = pins.showPinPanel(); allowed = false; resolve({ ok: true, pins: [{ message_id: 'one', content: 'private' }] }); await done;
    expect(document.getElementById('pin-panel').style.display).toBe('none');
    expect(unwatch).toHaveBeenCalledOnce(); expect(clearTimer).toHaveBeenCalledOnce();
  });
  it('refuses unpin controls bound to another thread', () => {
    const onUnavailable = vi.fn(); const { pins, sent } = make({ onUnavailable });
    pins.unpinMsg('one', 'room:other-room'); expect(sent).toEqual([]); expect(onUnavailable).toHaveBeenCalledOnce();
  });
});
it('offers retry for an offline gateway pin panel and requests the same thread after reconnect', async () => {
  const socket = { readyState: 3, send: vi.fn() }, { pins } = make({ socket });
  const rows = []; document.getElementById('pin-list').appendChild = row => rows.push(row);
  pins.showPinPanel(); expect(rows[0].textContent).toBe('btn.retry'); expect(socket.send).not.toHaveBeenCalled();
  socket.readyState = 1; rows[0].onclick();
  expect(JSON.parse(socket.send.mock.calls[0][0])).toEqual({ cmd: 'get_pins', thread_id: 'room:room-1' }); pins.closePinPanel();
});
it('reports failed gateway pin admission without throwing from the menu handler', () => {
  const onSaveFailed = vi.fn(), { pins } = make({ socket: { readyState: 1, send: () => { throw Error('closed'); } }, onSaveFailed });
  expect(() => pins.pinMsg('one')).not.toThrow(); expect(onSaveFailed).toHaveBeenCalledWith({ reason: 'offline' });
});

it('contains an online socket closing during an extra-pin request', async () => {
    const socket = { readyState:1, send:()=>{ throw Error('closed'); } };
    const { pins } = make({socket, readExtraPins:async()=>({ok:true,pins:[]})});
    await expect(pins.showPinPanel()).resolves.toBeUndefined();
    pins.closePinPanel();
});
