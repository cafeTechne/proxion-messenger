import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
    browserDmFileBuildMode, parseBrowserDmFileMode, browserDmFileMode,
    browserRoomFileBuildMode, parseBrowserRoomFileMode, browserRoomFileMode,
} from './browser-dm-file-policy.mjs';
import { DIRECT_STREAM_MAX_BYTES } from './direct-file-stream.js';
import { FILE_MIMES, FILE_TAG_BYTES, SEALED_FILE_NAME, SEALED_FILE_MIME } from './e2e-secondary.js';
import { captureMediaTarget } from './media.js';
import { injectWebHead } from './scripts/build-web.mjs';
import { legacyDmMediaFixtureHtml } from './scripts/e2e-signin.mjs';

describe('browser DM attachment rollout policy', () => {
    it('makes direct the unconfigured default and distinguishes an explicit outgoing pause', () => {
        expect(browserDmFileBuildMode()).toBe('direct');
        expect(browserDmFileBuildMode('1')).toBe('direct');
        expect(browserDmFileBuildMode('0')).toBe('paused');
    });
    it.each(['', 'true', 'false', 'legacy', ' 1', '1 ', '2', null, false, 1])('refuses an ambiguous build setting: %s', value => {
        expect(() => browserDmFileBuildMode(value)).toThrow('PROXION_DIRECT_FILES');
    });
    it.each([[], [''], [null], ['false'], ['legacy'], ['1', '1'], ['1', '0'], ['0', '1'], undefined].map(markers => [markers]))('fails closed for absent, malformed or conflicting markers: %j', markers => {
        expect(parseBrowserDmFileMode(markers)).toBe('paused');
    });
    it('reserves legacy behavior for a deliberately marked development fixture without a production mode', () => {
        expect(parseBrowserDmFileMode(['1'])).toBe('direct'); expect(parseBrowserDmFileMode(['0'])).toBe('paused');
        expect(parseBrowserDmFileMode([], true)).toBe('legacy');
        expect(parseBrowserDmFileMode(['1'], true)).toBe('direct');
        expect(parseBrowserDmFileMode(['bad'], true)).toBe('paused');
        const doc = values => ({ querySelectorAll: selector => (values[selector] || []).map(content => ({ getAttribute: () => content })) });
        expect(browserDmFileMode(doc({}))).toBe('paused');
        expect(browserDmFileMode(doc({ 'meta[name="proxion-legacy-dm-media-fixture"]': ['1'] }))).toBe('legacy');
        expect(browserDmFileMode(doc({ 'meta[name="proxion-legacy-dm-media-fixture"]': ['1', '1'] }))).toBe('paused');
        expect(browserDmFileMode(doc({ 'meta[name="proxion-direct-files"]': ['1'] }))).toBe('direct');
    });
    it('reconciles prepared HTML modes while retaining exactly one CSP and startup guard', () => {
        const direct = injectWebHead('<head><title>Files</title></head>');
        const paused = injectWebHead(direct, { directFiles: false });
        expect(paused.match(/name="proxion-direct-files"/g)).toHaveLength(1);
        expect(paused).toContain('name="proxion-direct-files" content="0"');
        expect(paused.match(/http-equiv="Content-Security-Policy"/g)).toHaveLength(1);
        expect(paused.match(/<script>/g)).toHaveLength(1);
        expect(injectWebHead(paused)).toBe(direct);
    });
    it('removes compatibility fixture selection when rebuilding a real artifact', () => {
        const fixture = legacyDmMediaFixtureHtml(injectWebHead('<head></head>'));
        expect(fixture).toContain('name="proxion-legacy-dm-media-fixture"');
        expect(fixture).not.toContain('name="proxion-direct-files"');
        const rebuilt = injectWebHead(fixture);
        expect(rebuilt).not.toContain('name="proxion-legacy-dm-media-fixture"');
        expect(rebuilt).toContain('name="proxion-direct-files" content="1"');
    });
});

describe('independent Solid room direct-transfer composer policy (R562-02)', () => {
    const doc = values => ({ querySelectorAll: selector => (values[selector] || []).map(content => ({ getAttribute: () => content })) });

    it('keeps Solid room mode strictly separate from browser-DM direct mode', () => {
        expect(browserRoomFileBuildMode()).toBe('legacy');
        expect(browserRoomFileBuildMode('1')).toBe('direct');
        expect(browserRoomFileBuildMode('0')).toBe('paused');
        expect(() => browserRoomFileBuildMode('true')).toThrow('PROXION_ROOM_DIRECT_FILES');

        expect(parseBrowserRoomFileMode([])).toBe('legacy');
        expect(parseBrowserRoomFileMode(['1'])).toBe('direct');
        expect(parseBrowserRoomFileMode(['0'])).toBe('paused');
        for (const bad of [[''], [null], ['legacy'], ['1', '1'], ['1', '0'], undefined, null]) {
            expect(parseBrowserRoomFileMode(bad)).toBe('paused');
        }

        const dmDirectOnly = doc({ 'meta[name="proxion-direct-files"]': ['1'] });
        expect(browserDmFileMode(dmDirectOnly)).toBe('direct');
        expect(browserRoomFileMode(dmDirectOnly)).toBe('legacy');

        const roomDirectDmPaused = doc({
            'meta[name="proxion-direct-files"]': ['0'],
            'meta[name="proxion-room-direct-files"]': ['1'],
        });
        expect(browserDmFileMode(roomDirectDmPaused)).toBe('paused');
        expect(browserRoomFileMode(roomDirectDmPaused)).toBe('direct');
    });

    it('reconciles optional room direct-file meta tags idempotently in injectWebHead', () => {
        const base = injectWebHead('<head><title>Room Files</title></head>');
        expect(base).not.toContain('proxion-room-direct-files');
        const roomDirect = injectWebHead(base, { roomDirectFiles: true });
        expect(roomDirect).toContain('name="proxion-room-direct-files" content="1"');
        const roomPaused = injectWebHead(roomDirect, { roomDirectFiles: false });
        expect(roomPaused.match(/name="proxion-room-direct-files"/g)).toHaveLength(1);
        expect(roomPaused).toContain('name="proxion-room-direct-files" content="0"');
        expect(injectWebHead(roomPaused)).toBe(base);
    });

    it('routes Solid room composer up to 2 TiB via _browserRoomDirect.offerFile when direct and refuses without pod fallback when paused', async () => {
        const source = readFileSync(new URL('./main.js', import.meta.url), 'utf8');
        const extract = name => {
            const match = new RegExp(`(?:async )?function ${name}\\(`).exec(source);
            const tail = source.slice(match.index), end = /^        }\r?$/m.exec(tail);
            return tail.slice(0, end.index + end[0].length);
        };
        function makeComposer(roomMode) {
            const deps = {
                activeView: { type: 'local_room', id: 'room-solid' },
                socket: { readyState: 1 },
                transport: { mode: 'web' },
                _browserDmFileMode: 'direct',
                _directFileProtocolEnabled: true,
                _browserRoomFileMode: roomMode,
                _isPodRoomView: () => true,
                _isPodDmView: () => false,
                _roomMediaContext: () => ({ roomId: 'room-solid', current: () => true }),
                _browserRoomDirect: { offerFile: vi.fn(async () => ({ ok: true, transferId: 'tx-1' })) },
                _roomMedia: { send: vi.fn(async () => ({ ok: true })) },
                _dmMedia: { send: vi.fn() },
                _directFileError: vi.fn(),
                _nativeMedia: { available: () => false },
                dmHistoryEnabled: () => true,
                _webRoomSessionId: () => 'sess-1',
                _conversationSupports: () => true,
                captureMediaTarget,
                showToast: vi.fn(),
                t: k => k,
                needsDownscale: vi.fn(() => true),
                downscaleImage: vi.fn(async f => f), _preparePhoto: async f => f,
                measureMedia: vi.fn(async () => null),
                secondary: { mustSeal: () => false, sealFile: vi.fn() },
                inlineFileLimit: () => 2 * 1024 * 1024,
                DM_ASSET_MAX: 25 * 1024 * 1024,
                DIRECT_STREAM_MAX_BYTES,
                FILE_MIMES,
                ROOM_FILE_MB: 2,
                FILE_TAG_BYTES,
                fileTransfer: { sendFileChunked: vi.fn() },
                WebSocket: { OPEN: 1 },
                SEALED_FILE_NAME,
                SEALED_FILE_MIME,
                _u8ToB64: () => 'QUJD',
                sendCmd: vi.fn(),
                podUploadFile: vi.fn(async () => null),
                crypto: { randomUUID: () => 'm-1' },
                FileReader: class { readAsDataURL() {} },
            };
            const fns = ['attachmentBlockReason', '_sendBrowserRoomAttachment', 'sendAttachmentFile'];
            const app = new Function(...Object.keys(deps), `${fns.map(extract).join('\n')}\nreturn { ${fns.join(', ')} };`)(...Object.values(deps));
            return { app, deps };
        }

        const twoGiB = { name: 'archive.zip', type: 'application/zip', size: 2 * 1024 * 1024 * 1024 };
        const twoTiB = { name: 'dataset.zip', type: 'application/zip', size: DIRECT_STREAM_MAX_BYTES };
        const overTwoTiB = { name: 'too-big.zip', type: 'application/zip', size: DIRECT_STREAM_MAX_BYTES + 1 };
        const hiResPng = { name: 'poster.png', type: 'image/png', size: 12 * 1024 * 1024 };

        const direct = makeComposer('direct');
        expect(direct.app.attachmentBlockReason(twoGiB)).toBeNull();
        expect(direct.app.attachmentBlockReason(twoTiB)).toBeNull();
        expect(direct.app.attachmentBlockReason(overTwoTiB)).toBe('file.tooLarge');
        await direct.app.sendAttachmentFile(hiResPng, { spoiler: true });
        expect(direct.deps.downscaleImage).not.toHaveBeenCalled();
        expect(direct.deps._browserRoomDirect.offerFile).toHaveBeenCalledWith(
            'room-solid',
            hiResPng,
            { name: 'poster.png', mime: 'image/png', spoiler: true },
            expect.objectContaining({ current: expect.any(Function) }),
        );
        expect(direct.deps._roomMedia.send).not.toHaveBeenCalled();

        const paused = makeComposer('paused');
        await paused.app.sendAttachmentFile(hiResPng);
        expect(paused.deps._directFileError).toHaveBeenCalledWith('file_sends_paused');
        expect(paused.deps._browserRoomDirect.offerFile).not.toHaveBeenCalled();
        expect(paused.deps._roomMedia.send).not.toHaveBeenCalled();

        const legacy = makeComposer('legacy');
        expect(legacy.app.attachmentBlockReason(twoGiB)).toBe('file.tooLarge');
        await legacy.app.sendAttachmentFile({ name: 'small.png', type: 'image/png', size: 1024 });
        expect(legacy.deps._roomMedia.send).toHaveBeenCalledTimes(1);
        expect(legacy.deps._browserRoomDirect.offerFile).not.toHaveBeenCalled();
    });
});
