import { it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
const main = readFileSync(new URL('./main.js', import.meta.url), 'utf8');
const source = main.slice(main.indexOf('        let _previewStream ='), main.indexOf("        document.getElementById('preview-camera')?.addEventListener"));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function harness() {
    const elements = {};
    const element = id => elements[id] ||= { style: { display: 'none' }, disabled: false, options: [], focus: vi.fn(),
        set innerHTML(value) { this.options = []; }, get innerHTML() { return ''; },
        appendChild(option) { this.options.push(option); }, play: async () => {} };
    const document = { getElementById: element, createElement: () => ({}), activeElement: { focus: vi.fn() } };
    const media = { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })), enumerateDevices: vi.fn(async () => []) };
    const toast = vi.fn();
    const controller = new Function('document', 'navigator', 'window', 'localStorage', 'mediaConstraints', 'mapDevices',
        'preferredDeviceId', '_referenceScope', 'showToast', 't', `let _referenceViewRevision = 0; ${source}\nreturn { open: openCallPreview, close: closeCallPreview };`)(
        document, { mediaDevices: media }, {}, { getItem: () => '' }, value => value,
        infos => ({ cameras: infos, mics: infos }), (list, saved) => saved || list[0]?.id || '', () => 'alice', toast, key => key);
    return { ...controller, media, toast, element };
}
it('keeps Join disabled until current capture is ready, and disables it on close', async () => {
    const h = harness(), capture = deferred(); h.media.getUserMedia.mockReturnValueOnce(capture.promise);
    const pending = h.open(vi.fn()); expect(h.element('preview-join').disabled).toBe(true);
    capture.resolve({ getTracks: () => [{ stop() {} }] }); await pending;
    expect(h.element('preview-join').disabled).toBe(false); h.close(); expect(h.element('preview-join').disabled).toBe(true);
});
it('does not populate a reopened preview from an earlier enumerateDevices result', async () => {
    const h = harness(), old = deferred(); h.media.enumerateDevices.mockReturnValueOnce(old.promise);
    const first = h.open(vi.fn()); await vi.waitFor(() => expect(h.media.enumerateDevices).toHaveBeenCalledOnce());
    h.close(); h.media.enumerateDevices.mockResolvedValueOnce([{ id: 'new', label: 'New camera' }]); await h.open(vi.fn());
    old.resolve([{ id: 'old', label: 'Former camera' }]); await first;
    expect(h.element('preview-camera').options[0].value).toBe('new');
});
it('does not place an unreviewed call when preview capture fails', async () => {
    const h = harness(), join = vi.fn(); h.media.getUserMedia.mockRejectedValueOnce(Error('camera unavailable'));
    await h.open(join); expect(join).not.toHaveBeenCalled(); expect(h.element('call-preview').style.display).toBe('flex');
    expect(h.element('preview-join').disabled).toBe(true); expect(h.toast).toHaveBeenCalled();
});
