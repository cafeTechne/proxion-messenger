// build-web.mjs — assemble the gateway-less "Proxion Web" static build.
//
// The desktop/self-host build serves web/index.html as-is (gateway mode). The
// Pages build is the same assets with two things injected into <head>:
//   1. <meta name="proxion-mode" content="web">   -> detectMode() picks web mode
//   2. a web Content-Security-Policy meta            -> defense-in-depth for the
//      static origin (talks only to pods over https + wss notifications)
// Injecting at build time keeps the tracked index.html clean, so a gateway that
// serves web/ directly is never accidentally put into web mode.
//
// Usage: node scripts/build-web.mjs <srcDir> <outDir>
// Copies srcDir -> outDir (minus dev-only files) and rewrites index.html.

import { cp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { verifyAuthBundleFiles, verifyPqBundleFiles } from './build-authn.mjs';
import { browserDmFileBuildMode, browserRoomFileBuildMode, BROWSER_DM_FILE_POLICY_VERSION } from '../browser-dm-file-policy.mjs';

// Frame-busting guard. The CSP below sets frame-ancestors 'none', but browsers
// ignore that directive in a <meta> CSP (it is header-only) and GitHub Pages
// cannot send headers, so the static /app/ origin would otherwise have no
// clickjacking defense. This runs before the app paints: it no-ops in a normal
// top-level context, and when framed it breaks out (or, if a cross-origin top
// blocks the navigation, hides the document so it cannot be clickjacked).
export const FRAME_BUST =
    "if(window.top!==window.self){try{window.top.location.replace(window.location.href)}catch(e){}" +
    "window.document.documentElement.style.display='none'}";

// CSP source expression for the inline guard, so it is allowed under a strict
// script-src without opening the origin to 'unsafe-inline'.
const FRAME_BUST_HASH = "'sha256-" + createHash('sha256').update(FRAME_BUST).digest('base64') + "'";

// The web CSP for the static build. 'self' for code, https/wss for the user's
// pod and Solid Notifications, data:/https: images for pod avatars, inline
// styles because index.html uses them throughout. script-src also allows the
// hashed frame-bust guard injected below.
export const WEB_CSP = [
    "default-src 'self'",
    "connect-src 'self' https: wss:",
    "img-src 'self' data: https:",
    "media-src 'self' data: blob:",
    "style-src 'self' 'unsafe-inline'",
    `script-src 'self' ${FRAME_BUST_HASH}`,
    "font-src 'self' data:",
    "base-uri 'self'",
    "frame-ancestors 'none'",
].join('; ');

export function clientDocumentForHost(template, appUrl) {
    const base = new URL(appUrl);
    if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash || !base.pathname.endsWith('/')) {
        throw Error('Public app URL must be an HTTPS directory URL without credentials, query or fragment');
    }
    const redirects = [base.href, new URL('index.html', base).href];
    return { ...template, client_id: new URL('clientid.jsonld', base).href,
        client_uri: base.href, redirect_uris: redirects,
        post_logout_redirect_uris: redirects.slice(), logo_uri: new URL('icons/icon-192.png', base).href };
}

// Pure: inject the web-mode meta, CSP, and frame-bust guard right after <head>.
// Idempotent — if the mode meta is already present the html is returned unchanged.
export function injectWebHead(html, { csp = WEB_CSP, directFiles = true, roomDirectFiles } = {}) {
    if (typeof directFiles !== 'boolean') throw Error('Direct-file build policy must be explicit');
    if (roomDirectFiles !== undefined && typeof roomDirectFiles !== 'boolean') throw Error('Room direct-file build policy must be boolean when provided');
    // Rebuilds reconcile the policy marker. Development fixture markers never
    // survive a production build, even when its input was a prepared index.
    html = html.replace(/\s*<meta\b(?=[^>]*\bname\s*=\s*["'](?:proxion-direct-files|proxion-room-direct-files|proxion-legacy-dm-media-fixture)["'])[^>]*>/gi, '');
    const fileMeta = '<meta name="proxion-direct-files" content="' + (directFiles ? '1' : '0') + '">'
        + (typeof roomDirectFiles === 'boolean' ? '\n    <meta name="proxion-room-direct-files" content="' + (roomDirectFiles ? '1' : '0') + '">' : '');
    const mode = /<meta\b(?=[^>]*\bname\s*=\s*["']proxion-mode["'])[^>]*>/i;
    if (mode.test(html)) return html.replace(mode, tag => tag + '\n    ' + fileMeta);
    const inject =
        `\n    <meta name="proxion-mode" content="web">` +
        '\n    ' + fileMeta +
        `\n    <meta http-equiv="Content-Security-Policy" content="${csp}">` +
        `\n    <script>${FRAME_BUST}</script>`;
    // Insert after the opening <head> (tolerate attributes/whitespace).
    return html.replace(/<head(\s[^>]*)?>/i, (m) => m + inject);
}

// Files and dirs that must not ship in the static build.
const DENY = new Set([
    'node_modules', 'scripts', 'visual-baseline', 'vendor-src',
    'package.json', 'package-lock.json', 'eslint.config.mjs', 'vitest.config.js', 'vitest.config.mjs',
    'README.md', 'solid-authn.provenance.json', 'pq.provenance.json', 'test-vectors',
]);
function _skip(src) {
    const base = src.replace(/\\/g, '/').split('/').pop();
    if (DENY.has(base)) return true;
    if (base.endsWith('.test.js')) return true;
    if (base.startsWith('smoke_')) return true;
    return false;
}

async function main() {
    const [srcDir, outDir] = process.argv.slice(2);
    if (!srcDir || !outDir) {
        console.error('usage: node scripts/build-web.mjs <srcDir> <outDir>');
        process.exit(2);
    }
    const fileMode = browserDmFileBuildMode(process.env.PROXION_DIRECT_FILES);
    const roomFileMode = browserRoomFileBuildMode(process.env.PROXION_ROOM_DIRECT_FILES);
    if (existsSync(join(srcDir, 'solid-authn.bundle.js'))) await verifyAuthBundleFiles(srcDir);
    if (existsSync(join(srcDir, 'pq.bundle.js'))) await verifyPqBundleFiles(srcDir);
    await mkdir(outDir, { recursive: true });
    await cp(srcDir, outDir, { recursive: true, filter: (s) => !_skip(s) });
    if (existsSync(join(srcDir, 'clientid.jsonld'))) {
        const template = JSON.parse(await readFile(join(srcDir, 'clientid.jsonld'), 'utf8'));
        const client = clientDocumentForHost(template, process.env.PROXION_PUBLIC_APP_URL || template.client_uri);
        await writeFile(join(outDir, 'clientid.jsonld'), JSON.stringify(client, null, 2) + '\n');
    }
    const idxPath = join(outDir, 'index.html');
    const html = await readFile(idxPath, 'utf8');
    await writeFile(idxPath, injectWebHead(html, {
        directFiles: fileMode === 'direct',
        ...(roomFileMode !== 'legacy' ? { roomDirectFiles: roomFileMode === 'direct' } : {}),
    }), 'utf8');
    const revision = process.env.PROXION_BUILD_REVISION || null;
    if (revision !== null && !/^[a-f0-9]{40}$/.test(revision)) throw Error('Invalid build revision');
    const assets = {};
    for (const name of ['index.html', 'sw.js', 'main.js', 'browser-dm-file-policy.mjs', 'connectivity.js', 'direct-file-stream.js', 'gateway-stream-bridge.js', 'room-direct-file.js', 'room-direct-files.js', 'room-direct-file-io.js', 'room-direct-file-panel.js', 'room-direct-file-runtime.js', 'native-direct-file-policy.js', 'crossmode-direct-file.js', 'crossroom-direct-file.js', 'native-room-direct-io.js', 'legacy-attachment-reshare.js', 'solid-authn.bundle.js', 'pq.bundle.js', 'clientid.jsonld']) {
        if (existsSync(join(outDir, name))) assets[name] = createHash('sha256').update(await readFile(join(outDir, name))).digest('hex');
    }
    const features = { browserDmAttachments: { policyVersion: BROWSER_DM_FILE_POLICY_VERSION, mode: fileMode } };
    await writeFile(join(outDir, 'build-info.json'), JSON.stringify({ schema: 1, revision, assets, features }, null, 2) + '\n');
    console.log(`Built Proxion Web -> ${outDir} (web mode + CSP injected)`);
}

// Run only as a CLI, not when imported by the test.
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('build-web.mjs')) {
    main().catch((e) => { console.error(e); process.exit(1); });
}
