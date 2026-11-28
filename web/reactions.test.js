import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createReactions } from './reactions.js';

// DOM stub: getElementById returns a fake element; createElement a fake span.
beforeEach(() => {
  const mkEl = () => ({
    style: {}, innerHTML: '', innerText: '', className: '', onclick: null,
    offsetWidth: 160, offsetHeight: 120, contains: () => false,
    appendChild() {}, classList: { contains: () => false },
  });
  global.document = {
    getElementById: () => mkEl(),
    createElement: () => mkEl(),
  };
  global.window = { innerWidth: 1000 };
});

function make(over = {}) {
  const sent = [];
  const socket = { readyState: 1, send: (s) => sent.push(JSON.parse(s)) };
  const messageReactions = over.messageReactions ?? {};
  const r = createReactions({
    getSocket: () => (over.socket === undefined ? socket : over.socket),
    getActiveView: () => (over.activeView === undefined ? { type: 'local_room', id: 'room-1' } : over.activeView),
    getSelfWebId: () => over.selfWebId ?? 'did:key:zSelf',
    getMessageReactions: () => messageReactions,
    sealReaction: over.sealReaction, onSealFailed: over.onSealFailed, send: over.send,
    canReact: over.canReact, getViewRevision: over.getViewRevision,
    saveVote: over.saveVote, onVoteFailed: over.onVoteFailed, getPollState: over.getPollState, canVotePoll: over.canVotePoll, onUnavailable: over.onUnavailable, getSessionId: over.getSessionId, saveReaction: over.saveReaction, onSaveFailed: over.onSaveFailed, getPodReactions: over.getPodReactions,
  });
  return { r, sent, messageReactions };
}

describe('handleReactionEvent', () => {
  it('adds a reactor, de-duplicating repeats', () => {
    const { r, messageReactions } = make();
    const ev = { message_id: 'm1', emoji: '👍', from_webid: 'did:key:zBob' };
    r.handleReactionEvent(ev, 'add');
    r.handleReactionEvent(ev, 'add'); // duplicate
    expect(messageReactions['m1']['👍']).toEqual(['did:key:zBob']);
  });
  it('removes a reactor', () => {
    const { r, messageReactions } = make({
      messageReactions: { m1: { '👍': ['did:key:zBob', 'did:key:zCarol'] } },
    });
    r.handleReactionEvent({ message_id: 'm1', emoji: '👍', from_webid: 'did:key:zBob' }, 'remove');
    expect(messageReactions['m1']['👍']).toEqual(['did:key:zCarol']);
  });
});

describe('renderReactions animation (D3)', () => {
  function capture() {
    const spans = [];
    const container = { innerHTML: '', appendChild: (s) => spans.push(s) };
    global.document = {
      getElementById: (id) => (id === 'reactions-m1' ? container : null),
      createElement: () => ({ style: {}, className: '', innerText: '', onclick: null }),
    };
    return spans;
  }
  it('adds reaction-anim only to the just-added emoji pill', () => {
    const spans = capture();
    const { r } = make({ messageReactions: { m1: { '👍': ['did:key:zBob'], '🎉': ['did:key:zCarol'] } } });
    r.renderReactions('m1', '👍');
    expect(spans.find(s => s.innerText.startsWith('👍')).className).toContain('reaction-anim');
    expect(spans.find(s => s.innerText.startsWith('🎉')).className).not.toContain('reaction-anim');
  });
  it('does not animate on a plain render (e.g. initial message render)', () => {
    const spans = capture();
    const { r } = make({ messageReactions: { m1: { '👍': ['did:key:zBob'] } } });
    r.renderReactions('m1');
    expect(spans[0].className).not.toContain('reaction-anim');
  });
});

describe('addEmoji', () => {
  it('routes to room_id for a room view', () => {
    const { r, sent } = make({ activeView: { type: 'local_room', id: 'room-1' } });
    r.addEmoji('🎉', 'm1');
    expect(sent).toContainEqual({ cmd: 'add_reaction', message_id: 'm1', emoji: '🎉', room_id: 'room-1' });
  });
  it('routes to cert_id for a DM view and falls back to lastEmojiMsgId', () => {
    const { r, sent } = make({ activeView: { type: 'dm', id: 'cert-9' } });
    r.state.lastEmojiMsgId = 'm-last';
    r.addEmoji('🔥'); // no msgId → uses state.lastEmojiMsgId
    expect(sent).toContainEqual({ cmd: 'add_reaction', message_id: 'm-last', emoji: '🔥', cert_id: 'cert-9' });
  });
});

describe('removeReaction', () => {
  it('sends remove_reaction with the right target', () => {
    const { r, sent } = make({ activeView: { type: 'local_room', id: 'room-1' } });
    r.removeReaction('👍', 'm1');
    expect(sent).toContainEqual({ cmd: 'remove_reaction', message_id: 'm1', emoji: '👍', room_id: 'room-1' });
  });
  it('is a no-op without a socket', () => {
    const { r, sent } = make({ socket: null });
    r.removeReaction('👍', 'm1');
    expect(sent).toHaveLength(0);
  });
});

describe('togglePicker', () => {
  it('records the active message id in state', () => {
    const { r } = make();
    r.togglePicker('m1', 100, 200);
    expect(r.state.lastEmojiMsgId).toBe('m1');
  });
  it('anchors to the message, overriding the resting right/bottom spot', () => {
    const { r } = make();
    const picker = document.getElementById('emoji-picker');
    const orig = document.getElementById;
    document.getElementById = (id) => (id === 'emoji-picker' ? picker : orig(id));
    r.togglePicker('m2', 100, 200);
    document.getElementById = orig;
    expect(picker.style.right).toBe('auto');
    expect(picker.style.bottom).toBe('auto');
    expect(picker.style.left).toMatch(/px$/);
    expect(picker.style.top).toMatch(/px$/);
  });
});

describe('custom-emoji reaction pills (R60A)', () => {
  it('renders a :name: key as an image pill when the room map has it', () => {
    const container = {
      style: {}, innerHTML: '', children: [],
      appendChild(c) { this.children.push(c); },
    };
    const made = [];
    global.document = {
      getElementById: (id) => (id.startsWith('reactions-') ? container : null),
      createElement: (tag) => {
        const el = { tag, style: {}, className: '', innerText: '', src: '', alt: '',
          children: [], appendChild(c) { this.children.push(c); }, setAttribute() {} };
        made.push(el);
        return el;
      },
      createTextNode: (t) => ({ text: t }),
    };
    const r = createReactions({
      getSocket: () => null,
      getActiveView: () => ({ type: 'local_room', id: 'room-1' }),
      getSelfWebId: () => 'did:key:zSelf',
      getMessageReactions: () => ({ m1: { ':blob:': ['did:key:zBob'] } }),
      getRoomEmojiMap: () => ({ blob: { mime: 'image/png', data_b64: 'QUJD' } }),
    });
    r.renderReactions('m1');
    const img = made.find(el => el.tag === 'img');
    expect(img).toBeTruthy();
    expect(img.src).toBe('data:image/png;base64,QUJD');
    expect(img.alt).toBe(':blob:');
  });
  it('unknown :name: keys fall back to literal text', () => {
    const container = { style: {}, innerHTML: '', children: [], appendChild(c) { this.children.push(c); } };
    global.document = {
      getElementById: () => container,
      createElement: (tag) => ({ tag, style: {}, children: [], appendChild(c) { this.children.push(c); } }),
      createTextNode: (t) => ({ text: t }),
    };
    const r = createReactions({
      getSocket: () => null,
      getActiveView: () => ({ type: 'local_room', id: 'room-1' }),
      getSelfWebId: () => 'did:key:zSelf',
      getMessageReactions: () => ({ m1: { ':nope:': ['did:key:zBob'] } }),
      getRoomEmojiMap: () => ({}),
    });
    r.renderReactions('m1');
    expect(container.children[0].innerText).toBe(':nope: 1');
  });
});

describe('reaction send is socket-state safe (silent-failure fix)', () => {
  it('does not throw when the socket is CONNECTING (readyState 0)', () => {
    const sent = [];
    const connectingSocket = { readyState: 0, send: (s) => sent.push(JSON.parse(s)) };
    const r = createReactions({
      getSocket: () => connectingSocket,
      getActiveView: () => ({ type: 'local_room', id: 'room-1' }),
      getSelfWebId: () => 'did:key:zSelf',
      getMessageReactions: () => ({}),
    });
    expect(() => r.addEmoji('👍', 'm1')).not.toThrow();
    expect(() => r.removeReaction('👍', 'm1')).not.toThrow();
    expect(sent).toHaveLength(0);   // graceful no-op, nothing sent on a non-open socket
  });
});

describe('reaction pills name the reactors and offer an add pill', () => {
  function render(reactions, resolveName) {
    const container = { innerHTML: '', children: [], appendChild(c) { this.children.push(c); } };
    global.document = {
      getElementById: (id) => (id === 'reactions-m1' ? container : null),
      createElement: (tag) => {
        const attrs = {};
        return { tag, style: {}, className: '', innerText: '', innerHTML: '', title: '', attrs,
          setAttribute(k, v) { attrs[k] = v; }, addEventListener() {} };
      },
      createTextNode: (t) => ({ text: t }),
    };
    const r = createReactions({
      getSocket: () => null,
      getActiveView: () => ({ type: 'local_room', id: 'room-1' }),
      getSelfWebId: () => 'did:key:zSelf',
      getMessageReactions: () => ({ m1: reactions }),
      resolveName,
    });
    r.renderReactions('m1');
    return { container, r };
  }
  it('sets title and aria-label from the resolver, with "You" for self', () => {
    const { container } = render({ '👍': ['did:key:zSelf', 'did:key:zBob'] }, (w) => (w === 'did:key:zBob' ? 'Bob' : ''));
    const pill = container.children[0];
    expect(pill.attrs['aria-label']).toBe('reaction.by');   // key only: no locale in tests
    expect(pill.title).toBe(pill.attrs['aria-label']);
  });
  it('appends one add-reaction button after the pills', () => {
    const { container } = render({ '👍': ['did:key:zBob'], '🎉': ['did:key:zCarol'] });
    const last = container.children[container.children.length - 1];
    expect(container.children).toHaveLength(3);
    expect(last.tag).toBe('button');
    expect(last.className).toContain('reaction-add');
    expect(last.attrs['aria-label']).toBe('reaction.add');
    expect(last.innerHTML).toContain('<svg');
    expect(typeof last.onclick).toBe('function');
  });
  it('shows no add pill when the row is empty', () => {
    const { container } = render({ '👍': [] });
    expect(container.children).toHaveLength(0);
  });
  it('the add pill opens the picker for this message', () => {
    const { container, r } = render({ '👍': ['did:key:zBob'] });
    const picker = { style: { display: 'none' }, offsetWidth: 160, offsetHeight: 120 };
    const prev = global.document.getElementById;
    global.document.getElementById = (id) => (id === 'emoji-picker' ? picker : prev(id));
    global.window = { innerWidth: 1000 };
    container.children[1].onclick({ stopPropagation() {} });
    expect(r.state.lastEmojiMsgId).toBe('m1');
    expect(picker.style.display).toBe('grid');
  });
});

describe('offline reactions are queued, not dropped', () => {
  it('a reaction on a closed socket goes to the queueing send', () => {
    const queued = [];
    const r = createReactions({
      getSocket: () => ({ readyState: 3, send() { throw new Error('closed'); } }),
      getActiveView: () => ({ type: 'local_room', id: 'room-1' }),
      getSelfWebId: () => 'did:key:zSelf',
      getMessageReactions: () => ({}),
      send: (p) => queued.push(p),
    });
    r.addEmoji('👍', 'm1');
    r.removeReaction('👍', 'm1');
    expect(queued).toEqual([
      { cmd: 'add_reaction', message_id: 'm1', emoji: '👍', room_id: 'room-1' },
      { cmd: 'remove_reaction', message_id: 'm1', emoji: '👍', room_id: 'room-1' },
    ]);
  });
});


describe('conversation reaction capabilities', () => {
  it('rejects programmatic voting, picker, add and remove without a supported protocol', () => {
    const sent = [];
    const onUnavailable = vi.fn();
    const reactions = { m1: { '1️⃣': ['me'] } };
    const r = createReactions({
      getSocket: () => ({ readyState: 1, send: (m) => sent.push(m) }),
      getActiveView: () => ({ type: 'local_room', id: 'pod-room' }),
      getSelfWebId: () => 'me', getMessageReactions: () => reactions,
      send: (p) => sent.push(p), canReact: () => false, onUnavailable,
    });
    r.votePoll('m1', '2️⃣');
    r.addEmoji('👍', 'm1');
    r.removeReaction('1️⃣', 'm1');
    r.togglePicker('m1', 0, 0);
    expect(sent).toEqual([]);
    expect(reactions).toEqual({ m1: { '1️⃣': ['me'] } });
    expect(onUnavailable).toHaveBeenCalledTimes(4);
  });

  it.each([false, true])('keeps poll counts visible with voting disabled when reactions supported=%s', supported => {
    const option = (emoji) => ({ dataset: { emoji }, attrs: {}, count: {}, bar: { style: {} },
      setAttribute(k, v) { this.attrs[k] = v; },
      querySelector(sel) { return sel === '.poll-opt-count' ? this.count : this.bar; } });
    const options = [option('1️⃣'), option('2️⃣')];
    const hint = {};
    const card = { querySelectorAll: () => options, querySelector: () => hint };
    const children = [];
    const container = { parentElement: { querySelector: () => card }, appendChild: (el) => children.push(el) };
    global.document.getElementById = () => container;
    const r = createReactions({
      getSelfWebId: () => 'me', getMessageReactions: () => ({ m1: { '1️⃣': ['me'], '2️⃣': ['someone'] } }),
      canReact: () => supported, canVotePoll: () => false,
    });
    r.renderReactions('m1');
    expect(options.map(o => o.disabled)).toEqual([true, true]);
    expect(options[0].attrs['aria-pressed']).toBe('true');
    expect(options.map(o => o.count.textContent)).toEqual(['1', '1']);
    expect(hint.textContent).toContain('poll.unavailable');
    expect(options.every(o => o.title.includes('poll.unavailable'))).toBe(true);
    expect(options[1].title).toContain('someone');
    expect(children).toEqual([]);
  });

  it('rechecks capabilities when switching back to a gateway conversation', () => {
    const sent = [];
    let supported = false;
    const r = createReactions({
      getActiveView: () => ({ type: 'local_room', id: 'gateway-room' }),
      getSelfWebId: () => 'me', getMessageReactions: () => ({}),
      send: (p) => sent.push(p), canReact: () => supported,
    });
    r.votePoll('m1', '1️⃣');
    supported = true;
    r.votePoll('m1', '1️⃣');
    expect(sent).toEqual([{ cmd: 'add_reaction', message_id: 'm1', emoji: '1️⃣', room_id: 'gateway-room' }]);
  });
});

describe('confirmed pod reactions', () => {
  it('waits for pod confirmation without sending gateway commands and permits retry after failure', async () => {
    const saveReaction = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true });
    const onSaveFailed = vi.fn();
    const h = make({ saveReaction, onSaveFailed });
    await h.r.addEmoji('👍', 'm1');
    expect(onSaveFailed).toHaveBeenCalledOnce();
    expect(h.messageReactions).toEqual({});
    await h.r.addEmoji('👍', 'm1');
    expect(saveReaction).toHaveBeenCalledTimes(2);
    expect(h.sent).toEqual([]);
    expect(saveReaction).toHaveBeenLastCalledWith({ type: 'local_room', id: 'room-1' }, 'm1', '👍', true);
  });
  it('coalesces repeated clicks while the pod operation is pending', async () => {
    let finish;
    const saveReaction = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const h = make({ saveReaction });
    const first = h.r.addEmoji('👍', 'm1'), second = h.r.addEmoji('👍', 'm1');
    expect(saveReaction).toHaveBeenCalledOnce();
    finish({ ok: true }); await Promise.all([first,second]);
    saveReaction.mockResolvedValueOnce({ ok: true });
    await h.r.removeReaction('👍', 'm1');
    expect(saveReaction).toHaveBeenLastCalledWith({ type: 'local_room', id: 'room-1' }, 'm1', '👍', false);
  });
});

describe('reaction session isolation', () => {
  it('does not reuse pending work or show old errors in a replacement session', async () => {
    let session = 1;
    const finish = [], onSaveFailed = vi.fn();
    const saveReaction = vi.fn(() => new Promise(resolve => finish.push(resolve)));
    const h = make({ saveReaction, getSessionId: () => session, onSaveFailed });
    const old = h.r.addEmoji('👍', 'm1');
    session++;
    const fresh = h.r.addEmoji('👍', 'm1');
    expect(saveReaction).toHaveBeenCalledTimes(2);
    finish[0]({ ok: false }); finish[1]({ ok: true });
    await Promise.all([old, fresh]);
    expect(onSaveFailed).not.toHaveBeenCalled();
  });
  it('rejects a picker selection after switching conversations or sessions', async () => {
    let session = 1;
    const options = { saveReaction: vi.fn(async () => ({ ok: true })),
      activeView: { type: 'local_room', id: 'room-1' }, getSessionId: () => session };
    const h = make(options);
    h.r.togglePicker('m1', 10, 10);
    options.activeView = { type: 'local_room', id: 'room-2' };
    await h.r.addEmoji('👍');
    options.activeView = { type: 'local_room', id: 'room-1' };
    h.r.togglePicker('m2', 10, 10); session++;
    await h.r.addEmoji('👍');
    expect(options.saveReaction).not.toHaveBeenCalled();
    expect(h.sent).toEqual([]);
  });
});

describe('independent poll capability', () => {
  it('refuses direct voting even when ordinary reactions work', () => {
    const onUnavailable = vi.fn(), saveReaction = vi.fn(async () => ({ ok: true }));
    const h = make({ canVotePoll: () => false, onUnavailable, saveReaction });
    h.r.votePoll('m1', '1️⃣');
    expect(onUnavailable).toHaveBeenCalledOnce();
    expect(saveReaction).not.toHaveBeenCalled();
    expect(h.sent).toEqual([]);
  });
});


describe('confirmed pod voting', () => {
  it('uses one desired-choice save, preserves failed state, and retries without reaction commands', async () => {
    const onVoteFailed = vi.fn(), saveVote = vi.fn().mockResolvedValue({ ok: true }).mockResolvedValueOnce({ ok: false });
    const h = make({ messageReactions: { m1: { '1️⃣': ['did:key:zSelf'] } }, saveVote, onVoteFailed });
    await h.r.votePoll('m1', '2️⃣');
    expect(h.messageReactions.m1).toEqual({ '1️⃣': ['did:key:zSelf'] });
    expect(onVoteFailed).toHaveBeenCalledOnce(); expect(h.sent).toEqual([]);
    await h.r.votePoll('m1', '2️⃣');
    expect(saveVote).toHaveBeenLastCalledWith({ type: 'local_room', id: 'room-1' }, 'm1', '2️⃣');
    await h.r.votePoll('m1', '1️⃣');
    expect(saveVote).toHaveBeenLastCalledWith({ type: 'local_room', id: 'room-1' }, 'm1', '');
  });
  it('coalesces pending choices and suppresses failures from an old session', async () => {
    let finish, session = 1;
    const saveVote = vi.fn(() => new Promise(resolve => { finish = resolve; })), onVoteFailed = vi.fn();
    const h = make({ saveVote, onVoteFailed, getSessionId: () => session });
    const first = h.r.votePoll('m1', '1️⃣'), second = h.r.votePoll('m1', '2️⃣');
    expect(saveVote).toHaveBeenCalledOnce(); session++;
    finish({ ok: false }); await Promise.all([first, second]);
    expect(onVoteFailed).not.toHaveBeenCalled(); expect(h.sent).toEqual([]);
  });
});

describe('retrying an uncertain vote response', () => {
  it('retries the intended clear even if a background read already cleared the selected option', async () => {
    const option = emoji => ({ dataset: { emoji }, count: {}, bar: { style: {} }, setAttribute() {},
      querySelector(selector) { return selector === '.poll-opt-count' ? this.count : this.bar; } });
    const options = [option('1️⃣'), option('2️⃣')], hint = {};
    let retry = null;
    const foot = { appendChild: button => { retry = button; button.remove = () => { retry = null; }; } };
    const card = { querySelectorAll: () => options, querySelector: selector => selector === '.poll-hint' ? hint : selector === '.poll-foot' ? foot : retry };
    const container = { parentElement: { querySelector: () => card }, appendChild() {}, innerHTML: '' };
    const saveVote = vi.fn().mockResolvedValueOnce({ ok: false, reason: 'confirmation_failed', pollRevision: 'version' }).mockResolvedValueOnce({ ok: true });
    const h = make({ messageReactions: { m1: { '1️⃣': ['did:key:zSelf'] } }, saveVote });
    global.document.getElementById = () => container;
    await h.r.votePoll('m1', '1️⃣');
    expect(retry?.textContent).toBe('poll.retryVote');
    h.messageReactions.m1 = {}; h.r.renderReactions('m1');
    await retry.onclick();
    expect(saveVote).toHaveBeenLastCalledWith({ type: 'local_room', id: 'room-1' }, 'm1', '', 'version');
    expect(retry).toBe(null); expect(h.sent).toEqual([]);
  });
});


describe('deferred reaction ownership and admission', () => {
  it.each(['account', 'socket', 'view', 'revision', 'capability', 'reset'])('does not send a seal completed after %s changes', async change => {
    let resolve, session = 'alice', revision = 1, allowed = true;
    const options = { activeView: { type: 'dm', id: 'bob' }, getSessionId: () => session,
      getViewRevision: () => revision, canReact: () => allowed,
      sealReaction: () => new Promise(r => { resolve = r; }) };
    const { r, sent } = make(options); const done = r.addEmoji('👍', 'one'); await Promise.resolve();
    if (change === 'account') session = 'carol';
    if (change === 'socket') options.socket = { readyState: 1, send: vi.fn() };
    if (change === 'view') options.activeView.id = 'someone-else';
    if (change === 'revision') revision++;
    if (change === 'capability') allowed = false;
    if (change === 'reset') r.reset();
    resolve({ emoji: 'sealed-token' }); await done;
    expect(sent).toEqual([]); if (options.socket) expect(options.socket.send).not.toHaveBeenCalled();
  });
  it('suppresses an old-account seal rejection', async () => {
    let reject, session = 'alice'; const onSealFailed = vi.fn();
    const { r } = make({ activeView: { type: 'dm', id: 'bob' }, getSessionId: () => session, onSealFailed,
      sealReaction: () => new Promise((resolve, fail) => { reject = fail; }) });
    const done = r.addEmoji('👍', 'one'); await Promise.resolve(); session = 'carol'; reject(Error('failed')); await done;
    expect(onSealFailed).not.toHaveBeenCalled();
  });
  it.each(['reaction', 'vote'])('handles a thrown %s adapter without gateway fallback and permits retry', async kind => {
    const failure = vi.fn(), adapter = vi.fn().mockImplementationOnce(() => { throw Error('offline'); }).mockResolvedValue({ ok: true });
    const { r, sent } = make(kind === 'vote' ? { saveVote: adapter, onVoteFailed: failure } : { saveReaction: adapter, onSaveFailed: failure });
    await (kind === 'vote' ? r.votePoll('one', '1️⃣') : r.addEmoji('👍', 'one'));
    expect(failure).toHaveBeenCalledOnce(); expect(sent).toEqual([]);
    await (kind === 'vote' ? r.votePoll('one', '1️⃣') : r.addEmoji('👍', 'one'));
    expect(adapter).toHaveBeenCalledTimes(2);
  });
  it.each(['false', 'throw'])('reports refused reaction send admission: %s', async kind => {
    const onSaveFailed = vi.fn(); const { r } = make({ onSaveFailed, send: () => { if (kind === 'throw') throw Error('closed'); return false; } });
    await r.addEmoji('👍', 'one'); expect(onSaveFailed).toHaveBeenCalledOnce();
  });
});
it('does not steal focus when a picker animation frame runs after close', () => {
  let frame; const focus = vi.fn(); const picker = { style: {}, offsetWidth: 160, offsetHeight: 100, querySelector: () => ({ focus }) };
  global.document.getElementById = () => picker;
  vi.stubGlobal('requestAnimationFrame', callback => { frame = callback; });
  try {
    const { r } = make(); r.togglePicker('one', 20, 20); r.closePicker(); frame();
    expect(focus).not.toHaveBeenCalled(); expect(r.state.lastEmojiMsgId).toBeNull();
  } finally { vi.unstubAllGlobals(); }
});
it('sends a completed current seal to the captured DM exactly once', async () => {
  const sealReaction = vi.fn(async () => ({ emoji: 'sealed', e2e: true }));
  const { r, sent } = make({ activeView: { type: 'dm', id: 'bob' }, sealReaction });
  await r.addEmoji('👍', 'one');
  expect(sent).toEqual([{ cmd: 'add_reaction', message_id: 'one', emoji: 'sealed', e2e: true, cert_id: 'bob' }]);
});
it('does not restore stale picker focus after an account change', () => {
  let session = 'alice'; const focus = vi.fn(), opener = { focus }, picker = { style: {}, offsetWidth: 160, offsetHeight: 100 };
  global.document.getElementById = () => picker; global.document.activeElement = opener; global.document.contains = () => true;
  const { r, sent } = make({ getSessionId: () => session }); r.togglePicker('one', 20, 20); session = 'bob';
  r.addEmoji('👍'); expect(focus).not.toHaveBeenCalled(); expect(sent).toEqual([]);
});
