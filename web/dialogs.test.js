import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { showConfirm, showPromptModal, cancelOpenDialogs, cancelDialog, installDialogDismiss, fieldInvalidState } from './dialogs.js';

// i18n's t() returns the key itself when no locale is loaded.

function classList() {
  const set = new Set();
  return {
    toggle: (c, on) => { if (on) set.add(c); else set.delete(c); },
    contains: (c) => set.has(c),
    add: (c) => set.add(c),
  };
}
function el(over = {}) {
  return { style: {}, textContent: '', hidden: false, disabled: false, checked: false, classList: classList(), ...over };
}

let els;
let doc;
beforeEach(() => {
  els = {
    'confirm-modal': el({ style: { display: 'none' } }),
    'confirm-title': el(),
    'confirm-msg': el(),
    'confirm-ok': el(),
    'confirm-cancel': el(),
    'confirm-check-row': el({ hidden: true }),
    'confirm-check': el(),
    'confirm-check-label': el(),
  };
  doc = { getElementById: (id) => els[id] || null };
});

describe('showConfirm', () => {
  it('fills title, message and verb, and opens', () => {
    showConfirm('Delete this room permanently?', () => {}, null,
      { title: 'Delete room?', confirmLabel: 'Delete room' }, doc);
    expect(els['confirm-title'].textContent).toBe('Delete room?');
    expect(els['confirm-msg'].textContent).toBe('Delete this room permanently?');
    expect(els['confirm-ok'].textContent).toBe('Delete room');
    expect(els['confirm-modal'].style.display).toBe('flex');
  });

  it('falls back to a generic title and Confirm/Cancel labels', () => {
    showConfirm('Sure?', () => {}, null, undefined, doc);
    expect(els['confirm-title'].textContent).toBe('confirm.title');
    expect(els['confirm-ok'].textContent).toBe('btn.confirm');
    expect(els['confirm-cancel'].textContent).toBe('btn.cancel');
  });

  it('danger swaps the accent button for the solid danger variant, and back', () => {
    showConfirm('x', () => {}, null, { danger: true }, doc);
    expect(els['confirm-ok'].classList.contains('btn--danger')).toBe(true);
    expect(els['confirm-ok'].classList.contains('btn--accent')).toBe(false);
    showConfirm('y', () => {}, null, {}, doc);
    expect(els['confirm-ok'].classList.contains('btn--danger')).toBe(false);
    expect(els['confirm-ok'].classList.contains('btn--accent')).toBe(true);
  });

  it('runs onConfirm once and closes on OK; runs onCancel on Cancel', () => {
    const ok = vi.fn(); const cancel = vi.fn();
    showConfirm('x', ok, cancel, {}, doc);
    els['confirm-ok'].onclick();
    expect(ok).toHaveBeenCalledTimes(1);
    expect(els['confirm-modal'].style.display).toBe('none');
    showConfirm('x', ok, cancel, {}, doc);
    els['confirm-cancel'].onclick();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(ok).toHaveBeenCalledTimes(1);
  });

  it('a checkLabel gates the OK button until the box is ticked', () => {
    const ok = vi.fn();
    showConfirm('wipe', ok, null, { checkLabel: 'I have a backup', danger: true }, doc);
    expect(els['confirm-check-row'].hidden).toBe(false);
    expect(els['confirm-check-label'].textContent).toBe('I have a backup');
    expect(els['confirm-ok'].disabled).toBe(true);
    els['confirm-ok'].onclick();
    expect(ok).not.toHaveBeenCalled();
    els['confirm-check'].checked = true;
    els['confirm-check'].onchange();
    expect(els['confirm-ok'].disabled).toBe(false);
    els['confirm-ok'].onclick();
    expect(ok).toHaveBeenCalledTimes(1);
  });

  it('the checkbox resets and hides for the next plain confirm', () => {
    showConfirm('wipe', () => {}, null, { checkLabel: 'I have a backup' }, doc);
    els['confirm-check'].checked = true;
    showConfirm('plain', () => {}, null, {}, doc);
    expect(els['confirm-check-row'].hidden).toBe(true);
    expect(els['confirm-check'].checked).toBe(false);
    expect(els['confirm-ok'].disabled).toBe(false);
  });
});

// ---- overlay / close-button dismissal ----
function fakeDialog({ cancelVisible = true } = {}) {
  const attrs = { role: 'dialog', 'data-dismissable': '' };
  const cancel = { classList: { contains: () => false }, visible: cancelVisible, click: vi.fn() };
  const xBtn = { classList: { contains: (c) => c === 'modal__close' }, visible: true, click: vi.fn() };
  const panel = { hasAttribute: () => false, getAttribute: () => null };
  const dialog = {
    style: { display: 'flex' },
    hasAttribute: (k) => k in attrs,
    getAttribute: (k) => attrs[k] ?? null,
    querySelectorAll: () => [xBtn, cancel],
  };
  xBtn.closest = (sel) => (sel === '.modal__close' ? xBtn : sel === '[role="dialog"]' ? dialog : null);
  return { dialog, cancel, xBtn, panel };
}
function fakeDoc() {
  const ls = {};
  return {
    addEventListener: (ev, fn) => { (ls[ev] ||= []).push(fn); },
    fire: (ev, e) => (ls[ev] || []).forEach((fn) => fn(e)),
  };
}
const shown = (b) => b.visible !== false;

describe('cancelDialog', () => {
  it('clicks the footer cancel control, not the header close button', () => {
    const { dialog, cancel, xBtn } = fakeDialog();
    cancelDialog(dialog, shown);
    expect(cancel.click).toHaveBeenCalledTimes(1);
    expect(xBtn.click).not.toHaveBeenCalled();
  });
  it('hides the dialog when it has no visible cancel control', () => {
    const { dialog, cancel } = fakeDialog({ cancelVisible: false });
    cancelDialog(dialog, shown);
    expect(cancel.click).not.toHaveBeenCalled();
    expect(dialog.style.display).toBe('none');
  });
});

describe('installDialogDismiss', () => {
  it('a press that starts and ends on the overlay cancels the dialog', () => {
    const d = fakeDoc(); installDialogDismiss(d, shown);
    const { dialog, cancel } = fakeDialog();
    d.fire('mousedown', { target: dialog });
    d.fire('mouseup', { target: dialog });
    expect(cancel.click).toHaveBeenCalledTimes(1);
  });
  it('a drag from inside the panel that ends on the overlay does not', () => {
    const d = fakeDoc(); installDialogDismiss(d, shown);
    const { dialog, cancel, panel } = fakeDialog();
    d.fire('mousedown', { target: panel });
    d.fire('mouseup', { target: dialog });
    expect(cancel.click).not.toHaveBeenCalled();
  });
  it('a press on a dialog without data-dismissable does nothing', () => {
    const d = fakeDoc(); installDialogDismiss(d, shown);
    const { dialog, cancel } = fakeDialog();
    dialog.hasAttribute = () => false;
    d.fire('mousedown', { target: dialog });
    d.fire('mouseup', { target: dialog });
    expect(cancel.click).not.toHaveBeenCalled();
  });
  it('the header close button routes through the cancel control', () => {
    const d = fakeDoc(); installDialogDismiss(d, shown);
    const { cancel, xBtn } = fakeDialog();
    const e = { target: xBtn, preventDefault: vi.fn() };
    d.fire('click', e);
    expect(cancel.click).toHaveBeenCalledTimes(1);
    expect(e.preventDefault).toHaveBeenCalled();
  });
});

describe('fieldInvalidState', () => {
  it('is invalid only for a non-empty, unstyled message', () => {
    expect(fieldInvalidState({ textContent: '', style: {} })).toBe(false);
    expect(fieldInvalidState({ textContent: 'Enter a name', style: {} })).toBe(true);
    expect(fieldInvalidState({ textContent: 'Found Alice', style: { color: '#4ade80' } })).toBe(false);
  });
});

describe('showPromptModal required option', () => {
  function promptDoc() {
    const ids = ['prompt-modal', 'prompt-input', 'prompt-error', 'prompt-title', 'prompt-msg', 'prompt-cancel', 'prompt-ok', 'prompt-form'];
    const m = Object.fromEntries(ids.map((id) => [id, el({ setAttribute() {}, focus() {} })]));
    return { m, doc: { getElementById: (id) => m[id] || null } };
  }
  it('keeps required input open on empty submit and resolves the corrected value', async () => {
    const f = promptDoc(), settled = vi.fn();
    const result = showPromptModal('Passphrase', { required: true }, f.doc);
    result.then(settled);
    f.m['prompt-form'].onsubmit({ preventDefault() {} });
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    expect(f.m['prompt-modal'].style.display).toBe('flex');
    expect(f.m['prompt-error'].textContent).toBe('field.required');
    f.m['prompt-input'].value = 'accepted';
    f.m['prompt-form'].onsubmit({ preventDefault() {} });
    expect(await result).toBe('accepted');
  });
  it('keeps optional empty input and cancellation distinct', async () => {
    const f = promptDoc();
    const result = showPromptModal('Optional', {}, f.doc);
    f.m['prompt-form'].onsubmit({ preventDefault() {} });
    expect(await result).toBe('');
    const cancelled = showPromptModal('Required', { required: true }, f.doc);
    f.m['prompt-cancel'].onclick();
    expect(await cancelled).toBeNull();
  });
  it('marks the field required only when asked, so :user-invalid can flag it', () => {
    const a = promptDoc();
    showPromptModal('Passphrase', { type: 'password', required: true }, a.doc);
    expect(a.m['prompt-input'].required).toBe(true);
    expect(a.m['prompt-input'].type).toBe('password');
    const b = promptDoc();
    showPromptModal('Name', {}, b.doc);
    expect(b.m['prompt-input'].required).toBe(false);
  });
});

describe('shared dialog completion lifecycle', () => {
  it('retains a nested replacement and settles the superseded outer caller', () => {
    const oldAction = vi.fn(), outerAction = vi.fn(), outerCancel = vi.fn(), nestedAction = vi.fn(), nestedCancel = vi.fn();
    const oldCancel = vi.fn(() => showConfirm('Nested?', nestedAction, nestedCancel, {}, doc));
    showConfirm('Old?', oldAction, oldCancel, {}, doc);
    const stale = els['confirm-ok'].onclick;
    const cancelOuter = showConfirm('Outer?', outerAction, outerCancel, {}, doc);
    expect(oldCancel).toHaveBeenCalledTimes(1);
    expect(outerCancel).toHaveBeenCalledTimes(1);
    expect(els['confirm-msg'].textContent).toBe('Nested?');
    cancelOuter(); stale();
    expect(nestedCancel).not.toHaveBeenCalled();
    els['confirm-ok'].onclick();
    expect(nestedAction).toHaveBeenCalledTimes(1);
    expect(oldAction).not.toHaveBeenCalled();
    expect(outerAction).not.toHaveBeenCalled();
  });
  it('does not repeat a destructive action through a captured handler after close', () => {
    const action = vi.fn(), cancel = vi.fn();
    showConfirm('Delete?', action, cancel, {}, doc);
    const ok = els['confirm-ok'].onclick, no = els['confirm-cancel'].onclick;
    ok(); ok(); no();
    expect(action).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
  });
  it('settles a replaced confirmation as cancellation and invalidates its old action', () => {
    const action = vi.fn(), cancel = vi.fn(), next = vi.fn();
    showConfirm('Old?', action, cancel, {}, doc);
    const stale = els['confirm-ok'].onclick;
    showConfirm('New?', next, null, {}, doc);
    stale();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(action).not.toHaveBeenCalled();
    expect(els['confirm-modal'].style.display).toBe('flex');
    els['confirm-ok'].onclick(); expect(next).toHaveBeenCalledTimes(1);
  });
  function promptFixture() {
    const ids = ['prompt-modal', 'prompt-input', 'prompt-title', 'prompt-msg', 'prompt-cancel', 'prompt-ok', 'prompt-form'];
    const m = Object.fromEntries(ids.map(id => [id, el({ setAttribute() {}, focus: vi.fn() })]));
    return { m, doc: { getElementById: id => m[id] || null } };
  }
  it('cancels the previous prompt promise when another caller replaces it', async () => {
    const f = promptFixture();
    const first = showPromptModal('Old?', {}, f.doc);
    const oldSubmit = f.m['prompt-form'].onsubmit;
    const settled = vi.fn(); first.then(settled);
    const second = showPromptModal('New?', {}, f.doc);
    await Promise.resolve(); expect(settled).toHaveBeenCalledWith(null);
    oldSubmit({ preventDefault() {} });
    expect(f.m['prompt-modal'].style.display).toBe('flex');
    f.m['prompt-input'].value = 'new answer';
    f.m['prompt-form'].onsubmit({ preventDefault() {} });
    expect(await second).toBe('new answer');
  });
  it('does not focus a cancelled prompt after its delayed focus timer', async () => {
    vi.useFakeTimers();
    try {
      const f = promptFixture(), result = showPromptModal('Name?', {}, f.doc);
      f.m['prompt-cancel'].onclick();
      await vi.runAllTimersAsync();
      expect(await result).toBeNull();
      expect(f.m['prompt-input'].focus).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});

describe('confirmation cancellation handle',()=>{
  it('lets its owner cancel without cancelling a later shared confirmation',()=>{
    const first=vi.fn(),cancel=vi.fn(),second=vi.fn();
    const close=showConfirm('First?',first,cancel,{},doc);
    expect(typeof close).toBe('function');
    showConfirm('Second?',second,null,{},doc);close();
    expect(cancel).toHaveBeenCalledOnce();expect(first).not.toHaveBeenCalled();
    expect(els['confirm-modal'].style.display).toBe('flex');els['confirm-ok'].onclick();expect(second).toHaveBeenCalledOnce();
  });
});

it('overlay dismissal selects an enabled cancel rather than a disabled first control', () => {
    const disabled = el({disabled:true, click:vi.fn()}), enabled = el({click:vi.fn()});
    const dialog = el({querySelectorAll:()=>[disabled,enabled]});
    cancelDialog(dialog,()=>true);
    expect(disabled.click).not.toHaveBeenCalled(); expect(enabled.click).toHaveBeenCalledOnce();
});

describe('modal close chrome and footer wrapping (items 23 and 25)', () => {
  const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('./style.css', import.meta.url), 'utf8');

  function modalBlock(id) {
    const start = html.indexOf(`id="${id}"`);
    expect(start).toBeGreaterThan(-1);
    const openEnd = html.indexOf('>', start);
    const nextModal = html.indexOf('role="dialog"', openEnd);
    return html.slice(start, nextModal === -1 ? html.length : nextModal);
  }

  it('includes a top-right .modal__close button on dismissible non-persistent modals', () => {
    const withClose = [
      'add-peer-modal', 'join-room-modal', 'meme-modal', 'room-create-modal',
      'disappear-modal', 'room-edit-modal', 'poll-modal', 'recovery-kit-modal',
      'key-backup-modal', 'key-restore-modal', 'e2e-verify-modal',
    ];
    for (const id of withClose) {
      const block = modalBlock(id);
      expect(block, id).toMatch(/<button[^>]*class="modal__close"[^>]*data-modal-cancel[^>]*data-i18n-attr="aria-label:btn\.close;title:btn\.close"/);
    }
  });

  it('omits .modal__close on flow-guarded and persistent modals', () => {
    const skipped = [
      'device-link-modal', 'pair-device-modal', 'call-preview',
      'confirm-modal', 'deeplink-confirm-modal', 'file-confirm-modal',
      'web-signin-modal', 'onboarding-modal', 'app-lock-setup-screen', 'app-lock-screen',
    ];
    for (const id of skipped) {
      expect(modalBlock(id), id).not.toContain('class="modal__close"');
    }
  });

  it('reserves solid .btn--danger for irreversible confirmation buttons in index.html', () => {
    // One exception: the contact card's Remove contact, set apart at the bottom.
    const rest = html.replace('class="btn btn--danger btn--block" id="contact-profile-remove-btn"', '');
    expect(rest).not.toMatch(/class="[^"]*\bbtn--danger\b[^"]*"/);
  });

  it('resets .modal__footer > .me-auto on narrow phones inside @layer utilities', () => {
    expect(css).toMatch(/@media\s*\(max-width:\s*480px\)\s*\{\s*\.modal__footer\s*>\s*\.me-auto\s*\{\s*margin-inline-end:\s*0;\s*\}\s*\}/);
  });

  it('places #confirm-modal on the confirm layer above stacked modals and supports aboveLock + cancelOpenDialogs', () => {
    expect(html).toMatch(/id="confirm-modal"[^>]*class="[^"]*\bmodal--confirm\b[^"]*"/);
    const cancel = vi.fn();
    showConfirm('Erase?', () => {}, cancel, { aboveLock: true }, doc);
    expect(els['confirm-modal'].classList.contains('modal--above-lock')).toBe(true);
    cancelOpenDialogs(doc);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(els['confirm-modal'].style.display).toBe('none');
    expect(els['confirm-modal'].classList.contains('modal--above-lock')).toBe(false);
  });
});
