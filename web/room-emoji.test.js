// room-emoji.js — R59G: token replacement safety, map hygiene.
import { describe, it, expect, vi } from 'vitest';
import { applyRoomEmoji, setRoomEmoji, getRoomEmoji, EMOJI_NAME_RE, createRoomEmoji } from './room-emoji.js';

const MAP = {
    partyparrot: { mime: 'image/gif', data_b64: 'QUJD' },
    ship_it: { mime: 'image/png', data_b64: 'REVG' },
};

describe('applyRoomEmoji (pure)', () => {
    it('replaces known :name: tokens with img tags', () => {
        const html = applyRoomEmoji('deploy :ship_it: now', MAP);
        expect(html).toContain('<img class="custom-emoji"');
        expect(html).toContain('data:image/png;base64,REVG');
        expect(html).toContain('alt=":ship_it:"');
    });
    it('leaves unknown names and stray colons untouched', () => {
        expect(applyRoomEmoji('a :nope: b', MAP)).toBe('a :nope: b');
        expect(applyRoomEmoji('10:30 meeting', MAP)).toBe('10:30 meeting');
        expect(applyRoomEmoji('', MAP)).toBe('');
        expect(applyRoomEmoji('x', {})).toBe('x');
        expect(applyRoomEmoji('x', null)).toBe('x');
    });
    it('multiple tokens in one message all resolve', () => {
        const html = applyRoomEmoji(':partyparrot: :ship_it: :partyparrot:', MAP);
        expect(html.match(/<img/g)).toHaveLength(3);
    });
    it('cannot be used for injection — names are charset-bound, values from the map only', () => {
        // A hostile "name" never matches the token regex…
        expect(applyRoomEmoji(':<script>:', MAP)).toBe(':<script>:');
        // …and escaped content around tokens stays escaped.
        const html = applyRoomEmoji('&lt;b&gt; :ship_it:', MAP);
        expect(html.startsWith('&lt;b&gt; ')).toBe(true);
    });
});

describe('setRoomEmoji / getRoomEmoji', () => {
    it('stores per-room and filters invalid names defensively', () => {
        setRoomEmoji('room-a', [
            { name: 'valid_one', mime: 'image/png', data_b64: 'AA==' },
            { name: 'Bad Name', mime: 'image/png', data_b64: 'AA==' },
            { name: 'x', mime: 'image/png', data_b64: 'AA==' },
        ]);
        expect(Object.keys(getRoomEmoji('room-a'))).toEqual(['valid_one']);
        expect(getRoomEmoji('room-other')).toEqual({});
    });
    it('name regex matches the server contract', () => {
        expect(EMOJI_NAME_RE.test('ab')).toBe(true);
        expect(EMOJI_NAME_RE.test('a'.repeat(32))).toBe(true);
        expect(EMOJI_NAME_RE.test('a'.repeat(33))).toBe(false);
        expect(EMOJI_NAME_RE.test('UPPER')).toBe(false);
        expect(EMOJI_NAME_RE.test('has-dash')).toBe(false);
    });
});

function manager(over = {}) {
    const elements = {};
    const element = () => ({ style: {}, children: [], listeners: {}, value: '', setAttribute() {},
        addEventListener(key, fn) { this.listeners[key] = fn; }, appendChild(el) { this.children.push(el); },
        set innerHTML(value) { this.html = value; this.children = []; } });
    global.document = { getElementById: id => elements[id] ||= element(), createElement: element };
    global.WebSocket = { OPEN: 1 };
    global.FileReader = class { readAsDataURL() { this.result = 'data:image/png;base64,QUJD'; this.onload(); } };
    const socket = { readyState: 1, send: vi.fn() };
    let scope = 'alice'; const options = { getSocket: () => socket, getScope: () => scope,
        showToast: vi.fn(), showPromptModal: vi.fn(async () => 'image'), ...over };
    const controller = createRoomEmoji(options); controller.wireRoomEmoji(); controller.openManageModal('first');
    const file = { name: 'image.png', type: 'image/png', size: 3 };
    return { controller, elements, socket, options, change: () => { scope = 'bob'; },
        upload: () => elements['room-emoji-upload-input'].listeners.change({ target: { files: [file], value: 'selected' } }) };
}
it('Cancel in emoji name prompt admits no upload', async () => {
    const h = manager({ showPromptModal: async () => null }); await h.upload();
    expect(h.socket.send.mock.calls.map(([wire]) => JSON.parse(wire).cmd)).toEqual(['list_room_emoji']);
});
it.each(['account', 'room', 'socket', 'close'])('does not upload after pending emoji prompt %s changes', async kind => {
    let resolve; const h = manager({ showPromptModal: () => new Promise(r => { resolve = r; }) }); const done = h.upload();
    if (kind === 'account') h.change();
    if (kind === 'room') h.controller.openManageModal('second');
    if (kind === 'socket') h.socket.readyState = 3;
    if (kind === 'close') h.elements['room-emoji-close'].listeners.click();
    resolve('image'); await done;
    expect(h.socket.send.mock.calls.map(([wire]) => JSON.parse(wire)).filter(row => row.cmd === 'add_room_emoji')).toEqual([]);
});
it('ignores a different room list while a manager is open', () => {
    const h = manager(); h.controller.handleRoomEmojiEvent({ room_id: 'second', emoji: [{ name: 'other', mime: 'image/png', data_b64: 'QUJD' }] });
    expect(h.elements['room-emoji-list'].children[0].textContent).toBe('roomEmoji.none');
});
it('reports a failed emoji file read instead of rejecting the input listener', async () => {
    const h = manager(); global.FileReader = class { readAsDataURL() { this.onerror(Error('read')); } };
    await h.upload(); expect(h.options.showToast).toHaveBeenCalled();
});
it('does not retarget an emoji whose file read completes in another manager', async () => {
    const h = manager(); let reader;
    global.FileReader = class { readAsDataURL() { reader = this; } };
    const done = h.upload(); await vi.waitFor(() => expect(reader).toBeDefined()); h.controller.openManageModal('second');
    reader.result = 'data:image/png;base64,QUJD'; reader.onload(); await done;
    expect(h.socket.send.mock.calls.map(([wire]) => JSON.parse(wire)).filter(row => row.cmd === 'add_room_emoji')).toEqual([]);
});
