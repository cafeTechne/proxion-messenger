// meme.js — R60B: caption layout math (pure parts).
import { describe, it, expect, vi } from 'vitest';
import { wrapCaption, captionFontPx, MEME_MAX_DIM, createMeme } from './meme.js';

describe('wrapCaption', () => {
    it('wraps greedily at the character budget', () => {
        expect(wrapCaption('one two three four', 9)).toEqual(['one two', 'three', 'four']);
    });
    it('keeps a single overlong word on its own line', () => {
        expect(wrapCaption('supercalifragilistic ok', 10)).toEqual(['supercalifragilistic', 'ok']);
    });
    it('caps at maxLines with an ellipsis', () => {
        const lines = wrapCaption('a b c d e f g h', 1, 3);
        expect(lines).toHaveLength(3);
        expect(lines[2].endsWith('…')).toBe(true);
    });
    it('handles empty and whitespace input', () => {
        expect(wrapCaption('', 10)).toEqual([]);
        expect(wrapCaption('   ', 10)).toEqual([]);
    });
});

describe('captionFontPx', () => {
    it('scales with height and shrinks for long captions', () => {
        const short = captionFontPx(800, 10);
        const medium = captionFontPx(800, 30);
        const long = captionFontPx(800, 60);
        expect(short).toBeGreaterThan(medium);
        expect(medium).toBeGreaterThan(long);
        expect(short).toBe(100);
    });
    it('never drops below the readable floor', () => {
        expect(captionFontPx(50, 100)).toBeGreaterThanOrEqual(14);
    });
    it('sane max dimension export', () => {
        expect(MEME_MAX_DIM).toBeGreaterThanOrEqual(512);
    });
});

function composer() {
    let scope = 'first'; const ctx = { drawImage() {}, strokeText() {}, fillText() {} };
    const elements = { 'meme-modal': { style: {} }, 'meme-top': { value: '', focus() {} }, 'meme-bottom': { value: '' },
        'meme-canvas': { getContext: () => ctx, toBlob: callback => { elements.finish = callback; } } };
    global.document = { getElementById: id => elements[id] }; global.createImageBitmap = vi.fn(async () => ({ width: 10, height: 10, close: vi.fn() }));
    const sendAttachmentFile = vi.fn(async () => {}), controller = createMeme({ showToast: vi.fn(), sendAttachmentFile, getScope: () => scope });
    return { controller, elements, sendAttachmentFile, change: () => { scope = 'second'; } };
}
it.each(['scope', 'close'])('does not send a meme encoded after %s changes', async kind => {
    const h = composer(); await h.controller.openWithBlob(new Blob(['image'])); const done = h.controller.sendMeme();
    if (kind === 'scope') h.change(); else h.controller.closeMeme();
    h.elements.finish(new Blob(['encoded'])); await done; expect(h.sendAttachmentFile).not.toHaveBeenCalled();
});
it('discards a bitmap whose load completes after the composer closes', async () => {
    const h = composer(); let resolve; const bitmap = { width: 10, height: 10, close: vi.fn() };
    global.createImageBitmap = () => new Promise(r => { resolve = r; });
    const done = h.controller.openWithBlob(new Blob()); h.controller.closeMeme(); resolve(bitmap); await done;
    expect(bitmap.close).toHaveBeenCalled(); expect(h.elements['meme-modal'].style.display).toBe('none');
});
