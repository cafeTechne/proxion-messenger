import { describe, it, expect, vi } from 'vitest';
import {
    compareVersions,
    parseSha256Sums,
    pickApkAsset,
    checkForApkUpdate,
    verifyApkDigest,
    isAndroidShell,
    setupApkUpdate,
    MAX_RELEASE_BYTES,
    MAX_SHA256SUMS_BYTES,
} from './apk-update.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = '0123456789abcdef'.repeat(4);

function makeStreamResponse(text, { ok = true, status = 200, headers = {} } = {}) {
    const bytes = new TextEncoder().encode(text);
    const hdrs = new Headers(headers);
    let sent = false;
    return {
        ok,
        status,
        headers: hdrs,
        body: {
            getReader() {
                return {
                    async read() {
                        if (sent) return { done: true, value: undefined };
                        sent = true;
                        return { done: false, value: bytes };
                    },
                    async cancel() {},
                    releaseLock() {},
                };
            },
            async cancel() {},
        },
    };
}

function makeChunkedResponse(chunkSize, count, { headers = {} } = {}) {
    const chunk = new Uint8Array(chunkSize).fill(65);
    const hdrs = new Headers(headers);
    let i = 0;
    let cancelled = false;
    return {
        get cancelled() { return cancelled; },
        ok: true,
        status: 200,
        headers: hdrs,
        body: {
            getReader() {
                return {
                    async read() {
                        if (i >= count) return { done: true, value: undefined };
                        i++;
                        return { done: false, value: chunk };
                    },
                    async cancel() { cancelled = true; },
                    releaseLock() {},
                };
            },
            async cancel() { cancelled = true; },
        },
    };
}

function makeRelease(overrides = {}) {
    return {
        tag_name: 'v0.4.0',
        draft: false,
        prerelease: false,
        html_url: 'https://github.com/cafeTechne/proxion-messenger/releases/tag/v0.4.0',
        assets: [
            {
                name: 'Proxion_0.4.0_arm64-v8a.apk',
                browser_download_url: 'https://github.com/cafeTechne/proxion-messenger/releases/download/v0.4.0/Proxion_0.4.0_arm64-v8a.apk',
            },
            {
                name: 'Proxion_0.4.0_x86_64.apk',
                browser_download_url: 'https://github.com/cafeTechne/proxion-messenger/releases/download/v0.4.0/Proxion_0.4.0_x86_64.apk',
            },
            {
                name: 'Proxion_0.4.0_universal.apk',
                browser_download_url: 'https://github.com/cafeTechne/proxion-messenger/releases/download/v0.4.0/Proxion_0.4.0_universal.apk',
            },
            {
                name: 'SHA256SUMS.txt',
                browser_download_url: 'https://github.com/cafeTechne/proxion-messenger/releases/download/v0.4.0/SHA256SUMS.txt',
            },
        ],
        ...overrides,
    };
}

describe('compareVersions', () => {
    it('compares major, minor, and patch numerically and ignores leading v', () => {
        expect(compareVersions('v1.2.3', '1.2.3')).toBe(0);
        expect(compareVersions('1.2.4', '1.2.3')).toBe(1);
        expect(compareVersions('1.2.3', '1.2.4')).toBe(-1);
        expect(compareVersions('1.10.0', '1.2.9')).toBe(1);
        expect(compareVersions('2.0.0', '1.99.99')).toBe(1);
        expect(compareVersions('0.0.1', '0.0.0')).toBe(1);
    });

    it('sorts prereleases before releases and orders prerelease identifiers per semver', () => {
        expect(compareVersions('1.2.3-rc.1', '1.2.3')).toBe(-1);
        expect(compareVersions('v1.2.3', '1.2.3-rc.1')).toBe(1);
        expect(compareVersions('1.2.3-alpha', '1.2.3-alpha.1')).toBe(-1);
        expect(compareVersions('1.2.3-alpha.1', '1.2.3-alpha.beta')).toBe(-1);
        expect(compareVersions('1.2.3-alpha.beta', '1.2.3-beta')).toBe(-1);
        expect(compareVersions('1.2.3-beta.2', '1.2.3-beta.11')).toBe(-1);
        expect(compareVersions('1.2.3-beta.11', '1.2.3-rc.1')).toBe(-1);
        expect(compareVersions('1.2.3-rc.1', '1.2.3-rc.1')).toBe(0);
    });

    it('ignores build metadata in precedence', () => {
        expect(compareVersions('1.2.3+build.1', '1.2.3+build.2')).toBe(0);
        expect(compareVersions('1.2.3-rc.1+sha.abc', '1.2.3-rc.1+sha.def')).toBe(0);
    });

    it('returns null on invalid input and never reports an update', () => {
        const bad = [
            '', ' ', '1', '1.2', '1.2.3.4', 'vv1.2.3', 'V1.2.3', ' 1.2.3', '1.2.3 ',
            '01.2.3', '1.02.3', '1.2.03', '1.2.3-01', '1.2.3-', '1.2.3+', 'latest',
            '99999999999999999999.0.0', null, undefined, 123, {},
        ];
        for (const value of bad) {
            const left = compareVersions(value, '1.0.0');
            const right = compareVersions('1.0.0', value);
            expect(left, String(value)).toBeNull();
            expect(right, String(value)).toBeNull();
            expect(left > 0).toBe(false);
            expect(right > 0).toBe(false);
        }
    });
});

describe('parseSha256Sums', () => {
    it('parses standard GNU sha256sum output with LF and CRLF endings', () => {
        const text = `${HASH_A}  Proxion_0.4.0_arm64-v8a.apk\n${HASH_C.toUpperCase()}  Proxion_0.4.0_universal.apk\n`;
        const sums = parseSha256Sums(text);
        expect(sums).toBeInstanceOf(Map);
        expect(sums.size).toBe(2);
        expect(sums.get('Proxion_0.4.0_arm64-v8a.apk')).toBe(HASH_A);
        expect(sums.get('Proxion_0.4.0_universal.apk')).toBe(HASH_C);

        const crlf = parseSha256Sums(`${HASH_A}  a.apk\r\n${HASH_B}  b.apk\r\n`);
        expect(crlf.get('a.apk')).toBe(HASH_A);
        expect(crlf.get('b.apk')).toBe(HASH_B);

        const noTrailing = parseSha256Sums(`${HASH_A}  only.apk`);
        expect(noTrailing.get('only.apk')).toBe(HASH_A);
    });

    it('rejects malformed lines, wrong spacing, bad hashes, and unsafe paths', () => {
        const badInputs = [
            '',
            '\n',
            null,
            undefined,
            `${HASH_A} single-space.apk`,
            `${HASH_A}   three-spaces.apk`,
            `${HASH_A}\ttab.apk`,
            `${HASH_A} *binary-mode.apk`,
            `${HASH_A}  *leading-star.apk`,
            `${'a'.repeat(63)}  short-hash.apk`,
            `${'a'.repeat(65)}  long-hash.apk`,
            `${'g'.repeat(64)}  non-hex.apk`,
            `${HASH_A}  good.apk\n\n${HASH_B}  blank-line.apk`,
            `${HASH_A}  good.apk\ngarbage line`,
            `${HASH_A}  ../escape.apk`,
            `${HASH_A}  dir/file.apk`,
            `${HASH_A}  dir\\file.apk`,
            `${HASH_A}  trailing-space.apk `,
            `${HASH_A}  .`,
            `${HASH_A}  ..`,
        ];
        for (const input of badInputs) {
            expect(parseSha256Sums(input), String(input)).toBeNull();
        }
    });

    it('rejects duplicate filenames even with identical hashes', () => {
        const same = `${HASH_A}  app.apk\n${HASH_A}  app.apk\n`;
        const diff = `${HASH_A}  app.apk\n${HASH_B}  app.apk\n`;
        expect(parseSha256Sums(same)).toBeNull();
        expect(parseSha256Sums(diff)).toBeNull();
    });

    it('rejects oversized SHA256SUMS text over 64 KiB', () => {
        const line = (n) => `${HASH_A}  file-${String(n).padStart(4, '0')}.apk\n`;
        const lines = [];
        let size = 0;
        let idx = 0;
        while (size + line(idx).length <= MAX_SHA256SUMS_BYTES) {
            const next = line(idx++);
            lines.push(next);
            size += next.length;
        }
        const fits = lines.join('');
        expect(fits.length).toBeLessThanOrEqual(MAX_SHA256SUMS_BYTES);
        expect(parseSha256Sums(fits)).toBeInstanceOf(Map);

        lines.push(line(idx));
        const over = lines.join('');
        expect(over.length).toBeGreaterThan(MAX_SHA256SUMS_BYTES);
        expect(parseSha256Sums(over)).toBeNull();
    });
});

describe('pickApkAsset', () => {
    it('picks the matching ABI asset and handles aliases', () => {
        const release = makeRelease();
        expect(pickApkAsset(release, 'arm64-v8a')?.name).toBe('Proxion_0.4.0_arm64-v8a.apk');
        expect(pickApkAsset(release, 'aarch64')?.name).toBe('Proxion_0.4.0_arm64-v8a.apk');
        expect(pickApkAsset(release, 'x86_64')?.name).toBe('Proxion_0.4.0_x86_64.apk');
    });

    it('falls back to universal when requested ABI is missing or omitted', () => {
        const release = makeRelease();
        expect(pickApkAsset(release, 'armeabi-v7a')?.name).toBe('Proxion_0.4.0_universal.apk');
        expect(pickApkAsset(release)?.name).toBe('Proxion_0.4.0_universal.apk');
    });

    it('does not confuse x86 with x86_64 and never picks a mismatched ABI', () => {
        const release = makeRelease({
            assets: [
                {
                    name: 'Proxion_0.4.0_arm64-v8a.apk',
                    browser_download_url: 'https://github.com/cafeTechne/proxion-messenger/releases/download/v0.4.0/Proxion_0.4.0_arm64-v8a.apk',
                },
                {
                    name: 'Proxion_0.4.0_x86_64.apk',
                    browser_download_url: 'https://github.com/cafeTechne/proxion-messenger/releases/download/v0.4.0/Proxion_0.4.0_x86_64.apk',
                },
            ],
        });
        expect(pickApkAsset(release, 'x86')).toBeNull();
        expect(pickApkAsset(release, 'armeabi-v7a')).toBeNull();
        expect(pickApkAsset(release)).toBeNull();
    });

    it('picks a single generic APK and ignores non-APK or non-HTTPS assets', () => {
        const release = makeRelease({
            assets: [
                {
                    name: 'Proxion_0.4.0_arm64-v8a.apk.sig',
                    browser_download_url: 'https://github.com/cafeTechne/proxion-messenger/releases/download/v0.4.0/Proxion_0.4.0_arm64-v8a.apk.sig',
                },
                {
                    name: 'Proxion_0.4.0_insecure.apk',
                    browser_download_url: 'http://github.com/cafeTechne/proxion-messenger/releases/download/v0.4.0/Proxion_0.4.0_insecure.apk',
                },
                {
                    name: 'Proxion_0.4.0.apk',
                    browser_download_url: 'https://github.com/cafeTechne/proxion-messenger/releases/download/v0.4.0/Proxion_0.4.0.apk',
                },
            ],
        });
        expect(pickApkAsset(release, 'arm64-v8a')?.name).toBe('Proxion_0.4.0.apk');
        expect(pickApkAsset({ assets: [] }, 'arm64-v8a')).toBeNull();
        expect(pickApkAsset(null, 'arm64-v8a')).toBeNull();
    });
});

describe('checkForApkUpdate', () => {
    it('returns update info with sha256 from SHA256SUMS.txt using unauthenticated GETs', async () => {
        const calls = [];
        const release = makeRelease();
        const sumsText = [
            `${HASH_A}  Proxion_0.4.0_arm64-v8a.apk`,
            `${HASH_B}  Proxion_0.4.0_universal.apk`,
        ].join('\n') + '\n';

        const fetchStub = vi.fn(async (url, opts) => {
            calls.push({ url, opts });
            if (url.endsWith('/releases/latest')) return makeStreamResponse(JSON.stringify(release));
            if (url.endsWith('/SHA256SUMS.txt')) return makeStreamResponse(sumsText);
            throw new Error(`unexpected URL: ${url}`);
        });

        const res = await checkForApkUpdate({
            fetch: fetchStub,
            currentVersion: '0.3.2',
            repo: 'cafeTechne/proxion-messenger',
            abi: 'arm64-v8a',
        });

        expect(res).toEqual({
            update: true,
            version: '0.4.0',
            apkUrl: 'https://github.com/cafeTechne/proxion-messenger/releases/download/v0.4.0/Proxion_0.4.0_arm64-v8a.apk',
            sha256: HASH_A,
            notesUrl: 'https://github.com/cafeTechne/proxion-messenger/releases/tag/v0.4.0',
        });
        expect(calls).toHaveLength(2);
        expect(calls[0].url).toBe('https://api.github.com/repos/cafeTechne/proxion-messenger/releases/latest');
        expect(calls[0].opts.method).toBe('GET');
        expect(calls[0].opts.credentials).toBe('omit');
        expect(calls[0].opts.headers?.Authorization).toBeUndefined();
        expect(calls[1].opts.credentials).toBe('omit');
        expect(calls[1].opts.headers?.Authorization).toBeUndefined();
    });

    it('returns { update: false } without fetching sums when already up to date', async () => {
        const fetchStub = vi.fn(async () => makeStreamResponse(JSON.stringify(makeRelease({ tag_name: 'v0.3.2' }))));
        const res = await checkForApkUpdate({ fetch: fetchStub, currentVersion: '0.3.2', repo: 'cafeTechne/proxion-messenger', abi: 'arm64-v8a' });
        expect(res).toEqual({ update: false });
        expect(fetchStub).toHaveBeenCalledTimes(1);
    });

    it('ignores drafts and prereleases', async () => {
        for (const override of [
            { draft: true },
            { prerelease: true },
            { tag_name: 'v0.5.0-rc.1', prerelease: false },
        ]) {
            const fetchStub = vi.fn(async () => makeStreamResponse(JSON.stringify(makeRelease(override))));
            const res = await checkForApkUpdate({ fetch: fetchStub, currentVersion: '0.3.2', repo: 'cafeTechne/proxion-messenger', abi: 'arm64-v8a' });
            expect(res).toEqual({ update: false });
            expect(fetchStub).toHaveBeenCalledTimes(1);
        }
    });

    it('returns { update: false } when release has no matching APK', async () => {
        const release = makeRelease({
            assets: [{ name: 'Proxion_0.4.0_amd64.AppImage', browser_download_url: 'https://github.com/owner/repo/releases/download/v0.4.0/Proxion_0.4.0_amd64.AppImage' }],
        });
        const fetchStub = vi.fn(async () => makeStreamResponse(JSON.stringify(release)));
        const res = await checkForApkUpdate({ fetch: fetchStub, currentVersion: '0.3.2', repo: 'cafeTechne/proxion-messenger', abi: 'arm64-v8a' });
        expect(res).toEqual({ update: false });
        expect(fetchStub).toHaveBeenCalledTimes(1);
    });

    it('returns { update: false, error } on network, HTTP, JSON, or checksum failure and never throws', async () => {
        const netErr = await checkForApkUpdate({
            fetch: async () => { throw new Error('offline'); },
            currentVersion: '0.3.2',
            repo: 'cafeTechne/proxion-messenger',
        });
        expect(netErr.update).toBe(false);
        expect(typeof netErr.error).toBe('string');

        const httpErr = await checkForApkUpdate({
            fetch: async () => makeStreamResponse('err', { ok: false, status: 500 }),
            currentVersion: '0.3.2',
            repo: 'cafeTechne/proxion-messenger',
        });
        expect(httpErr.update).toBe(false);
        expect(httpErr.error).toBe('http_error');

        const badJson = await checkForApkUpdate({
            fetch: async () => makeStreamResponse('{not-json'),
            currentVersion: '0.3.2',
            repo: 'cafeTechne/proxion-messenger',
        });
        expect(badJson.update).toBe(false);
        expect(typeof badJson.error).toBe('string');

        const missingSumsAsset = await checkForApkUpdate({
            fetch: async () => makeStreamResponse(JSON.stringify(makeRelease({
                assets: [makeRelease().assets[0]],
            }))),
            currentVersion: '0.3.2',
            repo: 'cafeTechne/proxion-messenger',
            abi: 'arm64-v8a',
        });
        expect(missingSumsAsset).toEqual({ update: false, error: 'missing_checksums' });

        const missingApkHash = await checkForApkUpdate({
            fetch: async (url) => (url.endsWith('/releases/latest')
                ? makeStreamResponse(JSON.stringify(makeRelease()))
                : makeStreamResponse(`${HASH_B}  other.apk\n`)),
            currentVersion: '0.3.2',
            repo: 'cafeTechne/proxion-messenger',
            abi: 'arm64-v8a',
        });
        expect(missingApkHash).toEqual({ update: false, error: 'missing_apk_checksum' });
    });

    it('rejects oversized release JSON (> 1 MiB) and SHA256SUMS (> 64 KiB)', async () => {
        // Declared Content-Length over 1 MiB
        const clRelease = await checkForApkUpdate({
            fetch: async () => makeStreamResponse('{}', { headers: { 'content-length': String(MAX_RELEASE_BYTES + 1) } }),
            currentVersion: '0.3.2',
            repo: 'cafeTechne/proxion-messenger',
        });
        expect(clRelease).toEqual({ update: false, error: 'response_too_large' });

        // Streamed release body over 1 MiB without Content-Length
        const bigReleaseStream = makeChunkedResponse(65536, 17); // 17 * 64 KiB > 1 MiB
        const streamRelease = await checkForApkUpdate({
            fetch: async () => bigReleaseStream,
            currentVersion: '0.3.2',
            repo: 'cafeTechne/proxion-messenger',
        });
        expect(streamRelease).toEqual({ update: false, error: 'response_too_large' });
        expect(bigReleaseStream.cancelled).toBe(true);

        // Streamed SHA256SUMS body over 64 KiB without Content-Length
        const bigSumsStream = makeChunkedResponse(16384, 5); // 80 KiB > 64 KiB
        const streamSums = await checkForApkUpdate({
            fetch: async (url) => (url.endsWith('/releases/latest')
                ? makeStreamResponse(JSON.stringify(makeRelease()))
                : bigSumsStream),
            currentVersion: '0.3.2',
            repo: 'cafeTechne/proxion-messenger',
            abi: 'arm64-v8a',
        });
        expect(streamSums).toEqual({ update: false, error: 'response_too_large' });
        expect(bigSumsStream.cancelled).toBe(true);
    });

    it('rejects invalid currentVersion or repo without making any network calls', async () => {
        const fetchStub = vi.fn();
        expect(await checkForApkUpdate({ fetch: fetchStub, currentVersion: 'not-semver', repo: 'cafeTechne/proxion-messenger' }))
            .toEqual({ update: false, error: 'invalid_version' });
        expect(await checkForApkUpdate({ fetch: fetchStub, currentVersion: '0.3.2', repo: '../bad/repo' }))
            .toEqual({ update: false, error: 'invalid_repo' });
        expect(fetchStub).not.toHaveBeenCalled();
    });

    it('falls back to a safe GitHub release tag URL if html_url is not on github.com', async () => {
        const release = makeRelease({ html_url: 'https://evil.example/phish' });
        const sumsText = `${HASH_A}  Proxion_0.4.0_arm64-v8a.apk\n`;
        const res = await checkForApkUpdate({
            fetch: async (url) => (url.endsWith('/releases/latest')
                ? makeStreamResponse(JSON.stringify(release))
                : makeStreamResponse(sumsText)),
            currentVersion: '0.3.2',
            repo: 'cafeTechne/proxion-messenger',
            abi: 'arm64-v8a',
        });
        expect(res.update).toBe(true);
        expect(res.notesUrl).toBe('https://github.com/cafeTechne/proxion-messenger/releases/tag/v0.4.0');
    });
});

describe('verifyApkDigest', () => {
    // Known SHA-256 vectors: "" and "proxion-apk-test"
    const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const HELLO_SHA256 = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'; // "hello"

    it('matches valid SHA-256 digests regardless of hex case and buffer view', async () => {
        const hello = new TextEncoder().encode('hello');
        expect(await verifyApkDigest(hello, HELLO_SHA256)).toBe(true);
        expect(await verifyApkDigest(hello, HELLO_SHA256.toUpperCase())).toBe(true);
        expect(await verifyApkDigest(hello.buffer, HELLO_SHA256)).toBe(true);
        expect(await verifyApkDigest(new DataView(hello.buffer), HELLO_SHA256)).toBe(true);
        expect(await verifyApkDigest(new Uint8Array(0), EMPTY_SHA256)).toBe(true);
    });

    it('returns false on digest mismatch or invalid inputs', async () => {
        const hello = new TextEncoder().encode('hello');
        const wrongLastByte = HELLO_SHA256.slice(0, -1) + '5';
        const wrongFirstByte = '3' + HELLO_SHA256.slice(1);
        expect(await verifyApkDigest(hello, wrongLastByte)).toBe(false);
        expect(await verifyApkDigest(hello, wrongFirstByte)).toBe(false);
        expect(await verifyApkDigest(new TextEncoder().encode('hellp'), HELLO_SHA256)).toBe(false);
        expect(await verifyApkDigest(hello, 'not-hex')).toBe(false);
        expect(await verifyApkDigest(hello, '')).toBe(false);
        expect(await verifyApkDigest(null, HELLO_SHA256)).toBe(false);
        expect(await verifyApkDigest('hello', HELLO_SHA256)).toBe(false);
    });
});

describe('isAndroidShell and setupApkUpdate', () => {
    function fakeDoc() {
        const listeners = {};
        const makeEl = (tag) => {
            const elListeners = {};
            const el = {
                tagName: tag.toUpperCase(),
                hidden: true,
                disabled: false,
                textContent: '',
                children: [],
                className: '',
                href: '',
                target: '',
                rel: '',
                addEventListener(type, fn) {
                    listeners[type] = fn;
                    elListeners[type] = fn;
                },
                click(ev = {}) { return elListeners.click?.(ev); },
                replaceChildren() { this.children = []; },
                appendChild(node) { this.children.push(node); return node; },
            };
            return el;
        };
        const els = {
            'settings-apk-update-row': makeEl('div'),
            'settings-apk-update-btn': makeEl('button'),
            'settings-apk-update-status': makeEl('p'),
            'settings-app-version': { textContent: '0.3.2' },
        };
        return {
            els,
            listeners,
            getElementById: (id) => els[id] || null,
            createTextNode: (text) => ({ nodeType: 3, textContent: text }),
            createElement: (tag) => makeEl(tag),
        };
    }

    it('detects Android Tauri shell only when both __TAURI__ and Android UA are present', () => {
        const androidUa = { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36' };
        const desktopUa = { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36' };
        const iosUa = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' };
        expect(isAndroidShell({ __TAURI__: {} }, androidUa)).toBe(true);
        expect(isAndroidShell({}, androidUa)).toBe(false);
        expect(isAndroidShell({ __TAURI__: {} }, desktopUa)).toBe(false);
        expect(isAndroidShell({ __TAURI__: {} }, iosUa)).toBe(false);
        expect(isAndroidShell(null, androidUa)).toBe(false);
        expect(isAndroidShell({ __TAURI__: {} }, null)).toBe(false);
    });

    it('stays dormant and runs nothing when isAndroidShell() is false', () => {
        const doc = fakeDoc();
        doc.els['settings-apk-update-row'].hidden = false;
        const fetchStub = vi.fn();
        const checkStub = vi.fn();
        const getVersion = vi.fn();

        const handle = setupApkUpdate({
            doc,
            win: { __TAURI__: { app: { getVersion } } },
            nav: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' },
            fetch: fetchStub,
            check: checkStub,
        });

        expect(handle).toEqual({ active: false });
        expect(doc.els['settings-apk-update-row'].hidden).toBe(true);
        expect(doc.listeners.click).toBeUndefined();
        expect(fetchStub).not.toHaveBeenCalled();
        expect(checkStub).not.toHaveBeenCalled();
        expect(getVersion).not.toHaveBeenCalled();
    });

    it('shows the row on Android shell without auto-fetching, and renders version + link on click', async () => {
        const doc = fakeDoc();
        const checkStub = vi.fn(async () => ({
            update: true,
            version: '0.4.0',
            apkUrl: 'https://github.com/cafeTechne/proxion-messenger/releases/download/v0.4.0/Proxion_0.4.0_arm64-v8a.apk',
            sha256: HASH_A,
            notesUrl: 'https://github.com/cafeTechne/proxion-messenger/releases/tag/v0.4.0',
        }));
        const t = (key, vars) => (key === 'update.availableVersion' ? `New ${vars.version}` : key);

        const openShell = vi.fn(async () => {});
        const handle = setupApkUpdate({
            doc,
            win: { __TAURI__: { app: { getVersion: async () => '0.3.2' }, shell: { open: openShell } } },
            nav: { userAgent: 'Mozilla/5.0 (Linux; Android 14; arm64-v8a)' },
            t,
            check: checkStub,
        });

        expect(handle.active).toBe(true);
        expect(doc.els['settings-apk-update-row'].hidden).toBe(false);
        // Opt-in only: no call until the button is pressed.
        expect(checkStub).not.toHaveBeenCalled();
        expect(typeof doc.listeners.click).toBe('function');

        await handle.checkNow();
        expect(checkStub).toHaveBeenCalledTimes(1);
        expect(checkStub).toHaveBeenCalledWith(expect.objectContaining({
            currentVersion: '0.3.2',
            abi: 'arm64-v8a',
        }));
        const status = doc.els['settings-apk-update-status'];
        expect(status.hidden).toBe(false);
        expect(status.children[0].textContent).toBe('New 0.4.0 ');
        expect(status.children[1].tagName).toBe('A');
        expect(status.children[1].href).toBe('https://github.com/cafeTechne/proxion-messenger/releases/tag/v0.4.0');
        expect(status.children[1].target).toBe('_blank');
        expect(status.children[1].rel).toBe('noopener noreferrer');
        expect(status.children[1].textContent).toBe('update.viewRelease');
        const prevented = vi.fn();
        status.children[1].click({ preventDefault: prevented });
        expect(prevented).toHaveBeenCalledOnce();
        expect(openShell).toHaveBeenCalledWith('https://github.com/cafeTechne/proxion-messenger/releases/tag/v0.4.0');
        expect(doc.els['settings-apk-update-btn'].disabled).toBe(false);
    });

    it('renders up-to-date and error states (with releases link) on click', async () => {
        const doc = fakeDoc();
        let next = { update: false };
        const handle = setupApkUpdate({
            doc,
            win: { __TAURI__: {} },
            nav: { userAgent: 'Mozilla/5.0 (Linux; Android 14)' },
            t: (k) => k,
            check: async () => next,
        });

        await handle.checkNow();
        expect(doc.els['settings-apk-update-status'].textContent).toBe('update.upToDate');

        next = { update: false, error: 'http_error' };
        await handle.checkNow();
        const status = doc.els['settings-apk-update-status'];
        expect(status.children[0].textContent).toBe('update.checkFailed');
        const link = status.children.find(n => n.tagName === 'A');
        expect(link.href).toBe('https://github.com/cafeTechne/proxion-messenger/releases');
        expect(link.textContent).toBe('update.viewReleases');
    });
});

describe('asset links are pinned to the repository releases', () => {
    const repo = 'cafeTechne/proxion-messenger';
    const asset = (url) => ({ name: 'Proxion_0.4.0_universal.apk', browser_download_url: url });
    it('accepts this repository release downloads', () => {
        const url = `https://github.com/${repo}/releases/download/v0.4.0/Proxion_0.4.0_universal.apk`;
        expect(pickApkAsset({ assets: [asset(url)] }, 'arm64-v8a', repo)?.browser_download_url).toBe(url);
    });
    it('rejects other hosts and other repositories', () => {
        for (const url of ['https://example.com/cafeTechne/proxion-messenger/releases/download/v0.4.0/a.apk',
            'https://github.com/someone/else/releases/download/v0.4.0/a.apk',
            'https://github.com/cafeTechne/proxion-messenger/raw/main/a.apk']) {
            expect(pickApkAsset({ assets: [asset(url)] }, 'arm64-v8a', repo)).toBeNull();
        }
    });
});
