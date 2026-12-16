import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { injectWebHead, WEB_CSP, FRAME_BUST, clientDocumentForHost } from './scripts/build-web.mjs';

describe('injectWebHead', () => {
    it('adds the web-mode meta so detectMode picks web', () => {
        const out = injectWebHead('<head>\n<title>x</title>\n</head>');
        expect(out).toMatch(/<meta name="proxion-mode" content="web">/);
    });

    it('adds a Content-Security-Policy meta', () => {
        const out = injectWebHead('<head></head>');
        expect(out).toContain('http-equiv="Content-Security-Policy"');
        expect(out).toContain(WEB_CSP);
    });

    it('inserts right after <head>, keeping existing head content', () => {
        const out = injectWebHead('<head>\n    <title>Proxion</title>\n</head>');
        expect(out.indexOf('proxion-mode')).toBeLessThan(out.indexOf('<title>'));
        expect(out).toContain('<title>Proxion</title>');
    });

    it('tolerates attributes on the head tag', () => {
        const out = injectWebHead('<head data-x="1">\n</head>');
        expect(out).toMatch(/<head data-x="1">\s*\n\s*<meta name="proxion-mode"/);
    });

    it('is idempotent', () => {
        const once = injectWebHead('<head></head>');
        expect(injectWebHead(once)).toBe(once);
    });

    it('defaults browser attachments to direct and uses explicit zero for outgoing pause', () => {
        const html = '<head></head>';
        expect(injectWebHead(html)).toContain('<meta name="proxion-direct-files" content="1">');
        expect(injectWebHead(html)).toContain('<meta name="proxion-room-direct-files" content="1">');
        expect(injectWebHead(html, { directFiles: false })).toContain('<meta name="proxion-direct-files" content="0">');
        expect(injectWebHead(html, { roomDirectFiles: false })).toContain('<meta name="proxion-room-direct-files" content="0">');
        expect(injectWebHead(injectWebHead(html))).toBe(injectWebHead(html));
    });

    it('CSP restricts default-src to self and allows pod https/wss', () => {
        expect(WEB_CSP).toContain("default-src 'self'");
        expect(WEB_CSP).toContain('connect-src');
        expect(WEB_CSP).toContain('wss:');
        expect(WEB_CSP).toContain("media-src 'self' data: blob:");
    });

    it('injects the frame-bust guard and whitelists it by hash in the CSP', () => {
        const hash = "'sha256-" + createHash('sha256').update(FRAME_BUST).digest('base64') + "'";
        expect(WEB_CSP).toContain(`script-src 'self' ${hash}`);
        const out = injectWebHead('<head></head>');
        expect(out).toContain(`<script>${FRAME_BUST}</script>`);
    });
});

describe('static build output', () => {
    it.each([undefined, '1', '0'])('builds an actual CLI artifact with a consistent default or configured mode: %s', setting => {
        const root = mkdtempSync(join(tmpdir(), 'proxion-file-build-')), src = join(root, 'src'), out = join(root, 'out');
        try {
            mkdirSync(src); writeFileSync(join(src, 'index.html'), '<head></head><body></body>');
            const env = { ...process.env }; delete env.PROXION_DIRECT_FILES; delete env.PROXION_ROOM_DIRECT_FILES;
            if (setting !== undefined) { env.PROXION_DIRECT_FILES = setting; env.PROXION_ROOM_DIRECT_FILES = setting; }
            execFileSync(process.execPath, [fileURLToPath(new URL('./scripts/build-web.mjs', import.meta.url)), src, out], { env });
            const html = readFileSync(join(out, 'index.html'), 'utf8'), info = JSON.parse(readFileSync(join(out, 'build-info.json'), 'utf8'));
            expect(html).toContain('name="proxion-direct-files" content="' + (setting === '0' ? '0' : '1') + '"');
            expect(html).toContain('name="proxion-room-direct-files" content="' + (setting === '0' ? '0' : '1') + '"');
            expect(html).not.toContain('name="proxion-legacy-dm-media-fixture"');
            expect(info.features.browserDmAttachments).toEqual({ policyVersion: 1, mode: setting === '0' ? 'paused' : 'direct' });
            expect(info.features.browserRoomAttachments).toEqual({ policyVersion: 1, mode: setting === '0' ? 'paused' : 'direct' });
            expect(info.assets['index.html']).toBe(createHash('sha256').update(html).digest('hex'));
        } finally { rmSync(root, { recursive: true, force: true }); }
    });
    it('rejects malformed policy before creating or overwriting output', () => {
        const root = mkdtempSync(join(tmpdir(), 'proxion-file-build-')), src = join(root, 'src'), out = join(root, 'out');
        try {
            mkdirSync(src); writeFileSync(join(src, 'index.html'), '<head></head>');
            const script = fileURLToPath(new URL('./scripts/build-web.mjs', import.meta.url)), env = { ...process.env, PROXION_DIRECT_FILES: 'legacy' };
            expect(() => execFileSync(process.execPath, [script, src, out], { env, stdio: 'pipe' })).toThrow();
            expect(existsSync(out)).toBe(false);
            mkdirSync(out); writeFileSync(join(out, 'index.html'), 'retained build');
            expect(() => execFileSync(process.execPath, [script, src, out], { env, stdio: 'pipe' })).toThrow();
            expect(readFileSync(join(out, 'index.html'), 'utf8')).toBe('retained build');
        } finally { rmSync(root, { recursive: true, force: true }); }
    });
    it('binds all OIDC client URLs to a custom host and subdirectory', () => {
        const doc = clientDocumentForHost({ scope: 'openid webid', client_id: 'https://old.example/clientid.jsonld' }, 'https://chat.example/messenger/');
        expect(doc.client_id).toBe('https://chat.example/messenger/clientid.jsonld');
        expect(doc.client_uri).toBe('https://chat.example/messenger/');
        expect(doc.redirect_uris).toEqual(['https://chat.example/messenger/', 'https://chat.example/messenger/index.html']);
        expect(doc.post_logout_redirect_uris).toEqual(doc.redirect_uris);
        expect(doc.logo_uri).toBe('https://chat.example/messenger/icons/icon-192.png');
        expect(doc.scope).toBe('openid webid');
    });
    it.each(['http://chat.example/app/', 'https://user:password@chat.example/app/', 'https://chat.example/app/?redirect=elsewhere', 'https://chat.example/app/#fragment', 'https://chat.example/app/index.html'])('refuses invalid public app base %s', base => {
        expect(() => clientDocumentForHost({}, base)).toThrow();
    });
    // The deployed app fetches locales relative to its own base, so the build
    // must ship locales/*.json alongside the JS (they are not in DENY and are not
    // dev-only). Run the real build and confirm the files land, while dev-only
    // files are filtered out.
    it('copies locales/*.json into the build and drops dev-only files', () => {
        const scriptPath = fileURLToPath(new URL('./scripts/build-web.mjs', import.meta.url));
        const root = mkdtempSync(join(tmpdir(), 'proxion-build-'));
        const src = join(root, 'src');
        const out = join(root, 'out');
        try {
            mkdirSync(join(src, 'locales'), { recursive: true });
            writeFileSync(join(src, 'index.html'), '<head></head><body></body>');
            writeFileSync(join(src, 'locales', 'en.json'), '{"app.title":"Proxion"}');
            writeFileSync(join(src, 'x.test.js'), '// dev only');
            writeFileSync(join(src, 'clientid.jsonld'), JSON.stringify({ client_uri: 'https://old.example/app/' }));
            execFileSync(process.execPath, [scriptPath, src, out], { stdio: 'pipe', env: { ...process.env, PROXION_PUBLIC_APP_URL: 'https://chat.example/app/' } });
            expect(existsSync(join(out, 'locales', 'en.json'))).toBe(true);
            const data = JSON.parse(readFileSync(join(out, 'locales', 'en.json'), 'utf8'));
            const buildInfo = JSON.parse(readFileSync(join(out, 'build-info.json'), 'utf8'));
            expect(buildInfo.schema).toBe(1);
            expect(buildInfo.revision).toBe(process.env.PROXION_BUILD_REVISION || null);
            expect(buildInfo.assets['index.html']).toMatch(/^[a-f0-9]{64}$/);
            const client = JSON.parse(readFileSync(join(out, 'clientid.jsonld'), 'utf8'));
            expect(client.client_id).toBe('https://chat.example/app/clientid.jsonld');
            expect(buildInfo.assets['clientid.jsonld']).toMatch(/^[a-f0-9]{64}$/);
            expect(data['app.title']).toBe('Proxion');
            expect(existsSync(join(out, 'x.test.js'))).toBe(false);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('frame-bust guard', () => {
    // Run the injected script body with a controlled `window` (it references only
    // window.*, so a Function param shadows the global).
    const run = (win) => new Function('window', FRAME_BUST)(win);

    it('no-ops in a top-level context', () => {
        const style = {};
        const win = { location: { href: 'https://app/', replace() {} }, document: { documentElement: { style } } };
        win.self = win; win.top = win;
        run(win);
        expect(style.display).toBeUndefined();
    });

    it('breaks out of a same-origin frame by navigating top', () => {
        const style = {};
        let navigated = '';
        const win = { location: { href: 'https://app/x' }, document: { documentElement: { style } } };
        win.self = win;
        win.top = { location: { replace: (u) => { navigated = u; } } };
        run(win);
        expect(navigated).toBe('https://app/x');
    });

    it('hides the document when a cross-origin top blocks the break-out', () => {
        const style = {};
        const win = { location: { href: 'https://app/' }, document: { documentElement: { style } } };
        win.self = win;
        win.top = { get location() { throw new Error('cross-origin'); } };
        run(win);
        expect(style.display).toBe('none');
    });
});
