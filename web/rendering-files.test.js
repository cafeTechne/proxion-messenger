// Attachments in history: stored room files are fetched (get_files) and filled
// in; files that are gone render an explicit unavailable state; the "📎 name"
// caption is not repeated next to the card.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createRendering, attachmentHtml, isFileCaption } from './rendering.js';
import { t } from './i18n.js';

function mkEl(over = {}) {
  const el = {
    _children: [],
    className: '', id: '', innerHTML: '', textContent: '', title: '', value: '',
    scrollTop: 0, scrollHeight: 1000, clientHeight: 500,
    style: {}, dataset: {},
    classList: { _s: new Set(), add(c){this._s.add(c);}, contains(c){return this._s.has(c);} },
    setAttribute() {}, addEventListener() {},
    appendChild(c){ el._children.push(c); if (c.id) els[c.id] = c; return c; },
    insertBefore(c){ el._children.unshift(c); return c; },
    querySelectorAll(){ return []; },
    querySelector(){ return null; },
    get firstElementChild(){ return el._children[0] || null; },
    nextElementSibling: null, nextSibling: null,
    ...over,
  };
  return el;
}

let els, sent, view, host;
beforeEach(() => {
  els = {};
  sent = [];
  view = { type: 'local_room', id: 'room-1' };
  host = { messageMap: {}, allMessages: [], userPresence: {} };
  global.WebSocket = { OPEN: 1 };
  global.document = {
    getElementById: (id) => (id in els ? els[id] : null),
    createElement: () => mkEl(),
  };
  global.localStorage = { getItem: () => null, setItem: () => {} };
});

function make() {
  return createRendering({
    getActiveView: () => view,
    getSocket: () => ({ readyState: 1, send: (m) => sent.push(JSON.parse(m)) }),
    getSelfWebId: () => 'did:key:zSelf',
    getSelfPubHex: () => null,
    getCurrentDisappearMs: () => 0,
    getMessageMap: () => host.messageMap,
    getAllMessages: () => host.allMessages,
    getUserPresence: () => host.userPresence,
    renderReactions: vi.fn(), openCtxMenu: vi.fn(), sendUpdateLastRead: vi.fn(),
    getRoomCode: () => 'CODE', renderWindow: 100, scrollBatch: 50,
  });
}

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('attachmentHtml states', () => {
  it('shows "not available on this device" for a file without bytes, never a bare name', () => {
    const html = attachmentHtml({ filename: 'report.pdf', unavailable: true });
    expect(html).toContain('attachment-unavailable');
    expect(html).toContain('report.pdf');
    expect(html).toContain(t('file.unavailable'));
    expect(html).not.toContain('data:');
  });

  it('a history DM file entry with no local copy is unavailable too', () => {
    expect(attachmentHtml({ filename: '' })).toContain('attachment-unavailable');
  });

  it('a stored room file without bytes renders a loading state', () => {
    const html = attachmentHtml({ filename: 'pic.png', mime_type: 'image/png', size: 70, stored: true });
    expect(html).toContain('attachment-loading');
    expect(html).toContain(t('file.loading'));
  });

  it('renders an image preview once the bytes are there', () => {
    const html = attachmentHtml({ filename: 'pic.png', mime_type: 'image/png', size: 70, data_b64: PNG_B64 });
    expect(html).toContain('msg-image-preview');
    expect(html).toContain(`data:image/png;base64,${PNG_B64}`);
  });

  it('escapes the filename', () => {
    const html = attachmentHtml({ filename: '<img src=x onerror=alert(1)>.png', unavailable: true });
    expect(html).not.toContain('<img src=x');
  });
});

describe('isFileCaption', () => {
  it('matches the gateway caption of a file message only', () => {
    expect(isFileCaption({ content: '📎 a.png', file: {} })).toBe(true);
    expect(isFileCaption({ content: '📎', file: {} })).toBe(true);
    expect(isFileCaption({ content: '📎 a.png' })).toBe(false);
    expect(isFileCaption({ content: 'look at this', file: {} })).toBe(false);
  });
});

describe('history files in the feed', () => {
  it('does not repeat the filename as message text', () => {
    els['message-feed'] = mkEl();
    const r = make();
    r.renderMessage({
      message_id: 'file-1', thread_id: 'room-1', from_webid: 'did:key:zA', timestamp: '2026-01-01T00:00:00Z',
      content: '📎 notes.txt',
      file: { filename: 'notes.txt', mime_type: 'text/plain', size: 5, data_b64: 'aGVsbG8=' },
    });
    const row = els['msg-file-1'];
    const body = row._children[1].innerHTML;
    expect(body).not.toContain('📎 notes.txt');
    expect(body).toContain('<span class="msg-text" dir="auto"></span>');
  });

  it('asks the gateway for stored room files in one batch and fills them in', async () => {
    els['message-feed'] = mkEl();
    const r = make();
    for (const id of ['file-a', 'file-b']) {
      r.renderMessage({
        message_id: id, thread_id: 'room-1', from_webid: 'did:key:zA', timestamp: '2026-01-01T00:00:00Z',
        content: '📎 pic.png', file: { filename: 'pic.png', mime_type: 'image/png', size: 70, stored: true },
      });
    }
    await flush();
    expect(sent).toEqual([{ cmd: 'get_files', message_ids: ['file-a', 'file-b'] }]);

    // Answer: one file arrives, the other is gone.
    const card = { outerHTML: '' };
    els['msg-file-a'].querySelector = (sel) => (sel === '.attachment' ? card : null);
    r.fillAttachment('file-a', { filename: 'pic.png', mime_type: 'image/png', size: 70, data_b64: PNG_B64 });
    expect(host.messageMap['file-a'].file.data_b64).toBe(PNG_B64);
    expect(card.outerHTML).toContain('msg-image-preview');

    const card2 = { outerHTML: '' };
    els['msg-file-b'].querySelector = (sel) => (sel === '.attachment' ? card2 : null);
    r.fillAttachment('file-b', null);
    expect(host.messageMap['file-b'].file.unavailable).toBe(true);
    expect(card2.outerHTML).toContain(t('file.unavailable'));
  });

  it('does not ask for files that already have bytes or are unavailable', async () => {
    els['message-feed'] = mkEl();
    const r = make();
    r.renderMessage({
      message_id: 'file-c', thread_id: 'room-1', from_webid: 'did:key:zA', timestamp: '2026-01-01T00:00:00Z',
      content: '📎 old.pdf', file: { filename: 'old.pdf', unavailable: true },
    });
    await flush();
    expect(sent).toEqual([]);
  });
});

describe('restored direct file presentation (round 549 finding 3)', () => {
  function renderRestored({ id, filename, mime, caption }) {
    view = { type: 'dm', id: 'bob' };
    const feed = els['message-feed'] = mkEl();
    const r = make();
    const base = { message_id: id, thread_id: 'bob', from_webid: 'https://pod.example/alice/profile/card#me', timestamp: '2026-01-01T00:00:00Z',
      content: caption, own: true, local: true, source: 'local_dm', sender_verified: true,
      file: { filename, mime_type: mime, size: 5, _directHash: 'a'.repeat(64), _directKind: mime.startsWith('audio/') ? 'voice' : 'file' } };
    r.renderMessage({ ...base, file: { ...base.file, unavailable: true } });
    const stale = els[`msg-${id}`];
    expect(stale._children[1].innerHTML).toContain(t('file.unavailable'));
    Object.assign(stale, { parentNode: feed, remove: vi.fn(() => { delete els[`msg-${id}`]; }), contains: () => false, previousElementSibling: null, nextSibling: null });
    const inserted = [];
    feed.insertBefore = node => { inserted.push(node); return node; };
    global.document.createDocumentFragment = () => mkEl();
    global.document.activeElement = null;
    // What direct-files present({ refresh: true }) emits after an exact reselection.
    r.renderMessage({ ...base, file: { ...base.file, data_b64: 'aGVsbG8=', _nativeAsset: id }, _refreshAttachment: true });
    return { stale, inserted };
  }

  it('replaces the unavailable card in place, keeping the caption and adding a download', () => {
    const { stale, inserted } = renderRestored({ id: 'direct-1', filename: 'report.pdf', mime: 'application/pdf', caption: 'Q3 numbers, final' });
    expect(stale.remove).toHaveBeenCalledTimes(1);
    expect(inserted).toHaveLength(1);
    const body = inserted[0]._children[1].innerHTML;
    expect(body).toContain('Q3 numbers, final');
    expect(body).toContain('download="report.pdf"');
    expect(body).not.toContain(t('file.unavailable'));
    expect(host.allMessages.filter(m => m.message_id === 'direct-1')).toHaveLength(1);
    expect(host.allMessages.find(m => m.message_id === 'direct-1').file.data_b64).toBe('aGVsbG8=');
    expect(host.messageMap['direct-1'].file.data_b64).toBe('aGVsbG8=');
  });

  it('gives a restored voice note a player', () => {
    const { inserted } = renderRestored({ id: 'direct-2', filename: 'voice.webm', mime: 'audio/webm', caption: 'voice.webm' });
    expect(inserted[0]._children[1].innerHTML).toMatch(/<audio[^>]*controls/);
  });
});

it('shows an edited native caption even when it starts with the attachment marker', () => {
  expect(isFileCaption({ file: {}, content: '📎 original.txt' })).toBe(true);
  expect(isFileCaption({ file: {}, content: '📎 my caption', native_edit_seq: 1 })).toBe(false);
});

describe('decrypted copy replaces a history placeholder', () => {
  it('re-renders the row when the live decrypt finishes after a history page showed "could not decrypt"', () => {
    view = { type: 'dm', id: 'bob' };
    const feed = els['message-feed'] = mkEl();
    const r = make();
    const base = { message_id: 'm-late', thread_id: 'bob', from_webid: 'did:key:zBob', timestamp: '2026-01-01T00:00:00Z' };
    r.renderMessage({ ...base, content: '[could not decrypt]', e2e: false });
    const stale = els['msg-m-late'];
    Object.assign(stale, { parentNode: feed, remove: vi.fn(() => { delete els['msg-m-late']; }), contains: () => false, previousElementSibling: null, nextSibling: null });
    feed.insertBefore = node => node;
    global.document.createDocumentFragment = () => mkEl();
    global.document.activeElement = null;
    r.renderMessage({ ...base, content: 'hello-b', e2e: false, _persistDm: true });
    expect(stale.remove).toHaveBeenCalledTimes(1);
    expect(host.allMessages.filter(m => m.message_id === 'm-late')).toHaveLength(1);
    expect(host.allMessages[0].content).toBe('hello-b');
    expect(host.messageMap['m-late'].content).toBe('hello-b');
  });
});
