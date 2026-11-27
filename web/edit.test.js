import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createEdit } from './edit.js';

let els;
function mkEl(over = {}) {
  return {
    style: {}, value: '', innerText: '', innerHTML: '', className: '', type: '',
    onclick: null, onkeydown: null,
    querySelector: () => null, closest: () => null,
    replaceWith() {}, appendChild() {}, remove() {}, after() {}, focus() {}, setAttribute() {},
    ...over,
  };
}
beforeEach(() => {
  els = {};
  global.document = {
    getElementById: (id) => (id in els ? els[id] : null),
    createElement: () => mkEl(),
  };
});

function make(over = {}) {
  const sent = [];
  const socket = { readyState: 1, send: (s) => sent.push(JSON.parse(s)) };
  const messageMap = over.messageMap ?? {};
  const edit = createEdit({
    getSocket: over.getSocket || (() => (over.socket === undefined ? socket : over.socket)),
    getActiveView: () => (over.activeView === undefined ? { type: 'local_room', id: 'room-1' } : over.activeView),
    getClientDid: () => over.clientDid ?? 'did:key:zSelf',
    getMessageMap: () => messageMap,
    getScope: over.getScope, sealEdit: over.sealEdit, send: over.send, onSealFailed: over.onSealFailed,
    saveEdit: over.saveEdit, onEditFailed: over.onEditFailed, canEdit: over.canEdit, refreshEditedMessage: over.refreshEditedMessage,
  });
  return { edit, sent, messageMap };
}

describe('startEdit', () => {
  it('records the editing id and swaps the text for an input', () => {
    const replaceWith = vi.fn();
    const textEl = mkEl({ innerText: 'hi', replaceWith });
    els['msg-m1'] = mkEl({ querySelector: (sel) => (sel === '.msg-text' ? textEl : null) });
    const { edit } = make();
    edit.startEdit('m1');
    expect(edit.state.editingMsgId).toBe('m1');
    expect(replaceWith).toHaveBeenCalled();
  });
  it('is a no-op when the message element is missing', () => {
    const { edit } = make();
    edit.startEdit('nope');
    expect(edit.state.editingMsgId).toBe(null);
  });
});

describe('commitEdit', () => {
  it('sends edit_local_message for a local room and clears editing state', () => {
    els['msg-m1'] = mkEl();
    const { edit, sent } = make({ activeView: { type: 'local_room', id: 'room-1' } });
    edit.state.editingMsgId = 'm1';
    edit.commitEdit('m1', '  new text  ');
    expect(sent).toContainEqual({
      cmd: 'edit_local_message', message_id: 'm1', thread_id: 'room-1',
      content: 'new text', from_webid: 'did:key:zSelf',
    });
    expect(edit.state.editingMsgId).toBe(null);
  });
  it('sends edit_message with cert_id for a DM', () => {
    els['msg-m1'] = mkEl();
    const { edit, sent } = make({ activeView: { type: 'dm', id: 'cert-9' } });
    edit.commitEdit('m1', 'x');
    expect(sent).toContainEqual({ cmd: 'edit_message', message_id: 'm1', content: 'x', cert_id: 'cert-9' });
  });
  it('refuses empty content', () => {
    const { edit, sent } = make();
    edit.commitEdit('m1', '   ');
    expect(sent).toHaveLength(0);
  });
});

describe('handleMessageEdited', () => {
  it('updates the cached message content', () => {
    const textEl = mkEl();
    els['msg-m1'] = mkEl({ querySelector: (sel) => (sel === '.msg-text' ? textEl : null) });
    const { edit, messageMap } = make({ messageMap: { m1: { content: 'old' } } });
    edit.handleMessageEdited({ message_id: 'm1', new_content: 'fresh', edited_at: '2026-01-01T00:00:00Z' });
    expect(messageMap.m1.content).toBe('fresh');
    expect(textEl.innerText).toBe('fresh');
  });
});

describe('multi-line inline editor', () => {
  function open(options = {}) {
    const created = [];
    global.document.createElement = (tag) => { const el = mkEl({ tag }); created.push(el); return el; };
    const textEl = mkEl({ innerText: 'line one' });
    let current = textEl;
    textEl.replaceWith = (n) => { current = n; };
    const msgEl = mkEl({
      querySelector: (sel) => {
        if (sel === '.msg-text') return current === textEl ? textEl : null;
        if (sel === '.edit-input') return current !== textEl && current.tag === 'textarea' ? current : null;
        return null;
      },
    });
    els['msg-m1'] = msgEl;
    const h = make(options);
    h.edit.startEdit('m1');
    const ta = created.find(e => e.tag === 'textarea');
    const restore = (n) => { current = n; };
    ta.replaceWith = restore;
    return { ...h, ta, textEl, created, current: () => current };
  }
  const key = (over) => ({ key: 'Enter', shiftKey: false, isComposing: false, preventDefault: vi.fn(), stopPropagation: vi.fn(), ...over });

  it('keeps a failed pod save draft and retries after confirmation', async () => {
    const saveEdit = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true,
      message: { content: 'Saved', edited_at: '2026-11-07T12:00:00Z', revision_id: 'rev2' } });
    const onEditFailed = vi.fn();
    const h = open({ saveEdit, onEditFailed, messageMap: { m1: { content: 'Original', revision_id: 'rev1' } } });
    h.ta.value = 'Saved';
    await h.edit.commitEdit('m1', h.ta.value);
    expect(h.edit.state.editingMsgId).toBe('m1');
    expect(h.ta.value).toBe('Saved');
    expect(h.ta.disabled).toBe(false);
    expect(onEditFailed).toHaveBeenCalledOnce();
    expect(h.sent).toEqual([]);
    await h.edit.commitEdit('m1', h.ta.value);
    expect(saveEdit).toHaveBeenLastCalledWith({ type: 'local_room', id: 'room-1' }, 'm1', 'Saved', 'rev1');
    expect(h.edit.state.editingMsgId).toBe(null);
    expect(h.messageMap.m1).toMatchObject({ content: 'Saved', revision_id: 'rev2' });
  });
  it('preserves a draft when another device edits and refuses stale completion after cancel', async () => {
    let resolve;
    const saveEdit = vi.fn(() => new Promise(r => { resolve = r; }));
    const h = open({ saveEdit, messageMap: { m1: { content: 'Original', revision_id: 'rev1' } } });
    h.ta.value = 'Draft';
    h.edit.handleMessageEdited({ message_id: 'm1', new_content: 'Remote edit', revision_id: 'rev2' });
    expect(h.ta.value).toBe('Draft');
    const pending = h.edit.commitEdit('m1', 'Draft');
    h.edit.cancelEdit('m1');
    resolve({ ok: true, message: { content: 'Draft' } });
    await pending;
    expect(h.messageMap.m1.content).toBe('Remote edit');
    expect(h.edit.state.editingMsgId).toBe(null);
  });

  it('uses an auto-growing textarea with the edit-input class', () => {
    const { ta } = open();
    expect(ta.tag).toBe('textarea');
    expect(ta.className).toBe('edit-input');
    expect(ta.value).toBe('line one');
    expect(typeof ta.oninput).toBe('function');
  });
  it('Enter saves, Shift+Enter leaves the newline to the textarea', () => {
    const { ta, sent } = open();
    const shift = key({ shiftKey: true });
    ta.onkeydown(shift);
    expect(shift.preventDefault).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
    ta.value = 'line one\nline two';
    ta.onkeydown(key());
    expect(sent[0]).toMatchObject({ cmd: 'edit_local_message', content: 'line one\nline two' });
  });
  it('ignores Enter while an IME composition is active', () => {
    const { ta, sent } = open();
    ta.onkeydown(key({ isComposing: true }));
    ta.onkeydown(key({ keyCode: 229 }));
    expect(sent).toHaveLength(0);
  });
  it('Escape cancels, restores the original element and stops the global handler', () => {
    const { ta, edit, textEl, current } = open();
    const esc = key({ key: 'Escape' });
    ta.onkeydown(esc);
    expect(esc.stopPropagation).toHaveBeenCalled();
    expect(edit.state.editingMsgId).toBe(null);
    expect(current()).toBe(textEl);
  });
  it('cancelEdit from outside (global Escape) still restores the text', () => {
    const { edit, textEl, current } = open();
    edit.cancelEdit('m1', 'line one');
    expect(current()).toBe(textEl);
    expect(edit.state.editingMsgId).toBe(null);
  });
  it('shows Save and Cancel buttons that commit and cancel', () => {
    const { created, edit, textEl, current, sent } = open();
    const cancel = created.find(e => e.className === 'edit-cancel-btn');
    const save = created.find(e => e.className === 'edit-confirm-btn');
    expect(cancel.textContent).toBe('btn.cancel');
    expect(save.textContent).toBe('btn.save');
    cancel.onclick();
    expect(current()).toBe(textEl);
    expect(edit.state.editingMsgId).toBe(null);
    edit.startEdit('m1');
    created.filter(e => e.className === 'edit-confirm-btn').pop().onclick();
    expect(sent[0]).toMatchObject({ cmd: 'edit_local_message', content: 'line one' });
  });
});

describe('offline edits are queued, not dropped', () => {
  it('hands the edit to the queueing send when the socket is gone', () => {
    els['msg-m1'] = mkEl();
    const queued = [];
    const edit = createEdit({
      getSocket: () => null,
      getActiveView: () => ({ type: 'local_room', id: 'room-1' }),
      getClientDid: () => 'did:key:zSelf',
      getMessageMap: () => ({}),
      send: (p) => queued.push(p),
    });
    edit.commitEdit('m1', 'fixed typo');
    expect(queued).toEqual([{ cmd: 'edit_local_message', message_id: 'm1', thread_id: 'room-1',
      content: 'fixed typo', from_webid: 'did:key:zSelf' }]);
  });
});


describe('poll edit structure', () => {
  it('opens a structured poll in the editor and refreshes confirmed state after cancel', () => {
    const card = mkEl({ innerText: 'Visible poll card' }), refreshEditedMessage = vi.fn(() => true);
    els['msg-m1'] = mkEl({ querySelector: selector => selector === '.poll-card' ? card : null });
    const content = '📊 Lunch?\n1️⃣ Soup\n2️⃣ Salad';
    const h = make({ messageMap: { m1: { content } }, refreshEditedMessage });
    h.edit.startEdit('m1');
    expect(h.edit.state._input.value).toBe(content);
    h.edit.cancelEdit('m1');
    expect(refreshEditedMessage).toHaveBeenCalledWith('m1');
  });
});


describe('edit admission and ownership', () => {
  function editor(over = {}) {
    let current;
    const original = mkEl({ innerText: 'Original', replaceWith: el => { current = el; } }); current = original;
    els['msg-m1'] = mkEl({ querySelector: sel => sel === '.msg-text' && current === original ? original : sel === '.edit-input' && current !== original ? current : null });
    const h = make({ ...over, messageMap: { m1: { content: 'Original' } } }); h.edit.startEdit('m1');
    return { ...h, input: h.edit.state._input };
  }
  it('refuses to route an editor opened in a different conversation', async () => {
    const options = { activeView: { type: 'local_room', id: 'one' } }; const h = editor(options);
    // make reads its own options object: replace the existing view in place.
    options.activeView.id = 'two'; await h.edit.commitEdit('m1', 'Draft'); expect(h.sent).toEqual([]);
  });
  it.each(['account', 'socket', 'cancel'])('does not send a seal completed after %s replacement', async kind => {
    let resolve, scope = 'alice'; const socket = { readyState: 1, send: vi.fn() }; let liveSocket = socket;
    const options = { activeView: { type: 'dm', id: 'bob' }, getSocket: () => liveSocket, getScope: () => scope,
      sealEdit: () => new Promise(r => { resolve = r; }) };
    const h = editor(options); const done = h.edit.commitEdit('m1', 'Draft'); await Promise.resolve();
    if (kind === 'account') scope = 'carol';
    if (kind === 'socket') liveSocket = { readyState: 1, send: vi.fn() };
    if (kind === 'cancel') h.edit.cancelEdit('m1');
    resolve({ content: 'sealed' }); await done; await Promise.resolve(); await Promise.resolve();
    expect(socket.send).not.toHaveBeenCalled();
  });
  it('retains the editable draft when send admission fails', async () => {
    const onEditFailed = vi.fn(), h = editor({ send: () => false, onEditFailed }); h.input.value = 'Draft';
    await h.edit.commitEdit('m1', 'Draft'); expect(h.edit.state.editingMsgId).toBe('m1');
    expect(h.input.value).toBe('Draft'); expect(h.input.disabled).not.toBe(true); expect(onEditFailed).toHaveBeenCalledOnce();
  });
  it('checks edit capability again at submit time', async () => {
    let allowed = true; const h = editor({ canEdit: () => allowed }); allowed = false;
    await h.edit.commitEdit('m1', 'Draft'); expect(h.sent).toEqual([]);
  });
});
it('coalesces a pending sealed edit and keeps the draft on encryption failure', async () => {
  let reject;
  const sealEdit = vi.fn(() => new Promise((resolve, fail) => { reject = fail; })), onSealFailed = vi.fn();
  const text = mkEl({ innerText: 'Original' });
  els['msg-m1'] = mkEl({ querySelector: sel => sel === '.msg-text' ? text : null });
  const { edit, sent } = make({ activeView: { type: 'dm', id: 'bob' }, sealEdit, onSealFailed });
  edit.startEdit('m1'); const input = edit.state._input; input.value = 'Draft';
  const pending = edit.commitEdit('m1', 'Draft'); expect(await edit.commitEdit('m1', 'Draft')).toBe(false);
  expect(sealEdit).toHaveBeenCalledOnce(); reject(Error('failed')); expect(await pending).toBe(false);
  expect(sent).toEqual([]); expect(input.value).toBe('Draft'); expect(input.disabled).toBe(false);
  expect(edit.state.editingMsgId).toBe('m1'); expect(onSealFailed).toHaveBeenCalledOnce();
});
it('ignores an adapter save completed in a replacement account with identical view and message IDs', async () => {
  let scope = 'alice', resolve;
  const text = mkEl({ innerText: 'Original' });
  els['msg-m1'] = mkEl({ querySelector: sel => sel === '.msg-text' ? text : null });
  const onEditFailed = vi.fn(); const { edit, messageMap } = make({ getScope: () => scope, onEditFailed,
    messageMap: { m1: { content: 'Original' } }, saveEdit: () => new Promise(r => { resolve = r; }) });
  edit.startEdit('m1'); const pending = edit.commitEdit('m1', 'Draft'); scope = 'bob';
  resolve({ ok: true, message: { content: 'Draft' } }); expect(await pending).toBe(false);
  expect(messageMap.m1.content).toBe('Original'); expect(onEditFailed).not.toHaveBeenCalled();
});
