// verify-web-build.mjs — verify static Proxion Web build manifest, mode marker,
// and SHA-256 asset digests before CI acceptance or Pages deployment.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { BROWSER_DM_FILE_POLICY_VERSION, parseBrowserDmFileMode, parseBrowserRoomFileMode } from '../browser-dm-file-policy.mjs';

export async function verifyWebBuild(outDir, { expectMode = 'direct', expectRoomMode = 'direct', expectRevision = null } = {}) {
    const info = JSON.parse(await readFile(join(outDir, 'build-info.json'), 'utf8'));
    if (info.schema !== 1) throw Error('Unexpected build-info.json schema: ' + info.schema);
    const feature = info.features?.browserDmAttachments;
    if (feature?.policyVersion !== BROWSER_DM_FILE_POLICY_VERSION) {
        throw Error('Unexpected browserDmAttachments policyVersion: ' + feature?.policyVersion);
    }
    if (feature?.mode !== expectMode) {
        throw Error(`Expected attachment mode ${expectMode}, got ${feature?.mode}`);
    }
    const roomFeature = info.features?.browserRoomAttachments;
    if (roomFeature?.policyVersion !== BROWSER_DM_FILE_POLICY_VERSION) {
        throw Error('Unexpected browserRoomAttachments policyVersion: ' + roomFeature?.policyVersion);
    }
    if (roomFeature?.mode !== expectRoomMode) {
        throw Error(`Expected room attachment mode ${expectRoomMode}, got ${roomFeature?.mode}`);
    }
    if (expectRevision !== null && info.revision !== expectRevision) {
        throw Error(`Expected revision ${expectRevision}, got ${info.revision}`);
    }
    const html = await readFile(join(outDir, 'index.html'), 'utf8');
    const markers = [...html.matchAll(/<meta\b[^>]*\bname\s*=\s*["']proxion-direct-files["'][^>]*>/gi)]
        .map(m => (/\bcontent\s*=\s*["']([^"']*)["']/i.exec(m[0]) || [])[1]);
    if (markers.length !== 1) throw Error('Expected exactly one proxion-direct-files meta marker, got ' + markers.length);
    const parsed = parseBrowserDmFileMode(markers);
    if (parsed !== expectMode) throw Error(`HTML marker resolved to ${parsed}, expected ${expectMode}`);
    const roomMarkers = [...html.matchAll(/<meta\b[^>]*\bname\s*=\s*["']proxion-room-direct-files["'][^>]*>/gi)]
        .map(m => (/\bcontent\s*=\s*["']([^"']*)["']/i.exec(m[0]) || [])[1]);
    if (roomMarkers.length !== 1) throw Error('Expected exactly one proxion-room-direct-files meta marker, got ' + roomMarkers.length);
    const parsedRoom = parseBrowserRoomFileMode(roomMarkers);
    if (parsedRoom !== expectRoomMode) throw Error(`HTML room marker resolved to ${parsedRoom}, expected ${expectRoomMode}`);
    const assets = info.assets || {};
    const names = Object.keys(assets);
    if (!names.length) throw Error('build-info.json declared no asset hashes');
    for (const name of names) {
        const digest = createHash('sha256').update(await readFile(join(outDir, name))).digest('hex');
        if (digest !== assets[name]) throw Error(`Asset digest mismatch for ${name}: expected ${assets[name]}, got ${digest}`);
    }
    return { mode: parsed, roomMode: parsedRoom, revision: info.revision, assets: names.length };
}

async function main() {
    const args = process.argv.slice(2);
    const outDir = args.find(arg => !arg.startsWith('--'));
    if (!outDir) {
        console.error('usage: node web/scripts/verify-web-build.mjs <outDir> [--expect-mode=direct|paused] [--expect-room-mode=direct|paused] [--expect-revision=<sha>]');
        process.exit(2);
    }
    const flag = prefix => args.find(arg => arg.startsWith(prefix))?.slice(prefix.length);
    const expectMode = flag('--expect-mode=') || 'direct';
    const expectRoomMode = flag('--expect-room-mode=') || 'direct';
    const expectRevision = flag('--expect-revision=') ?? null;
    const result = await verifyWebBuild(outDir, { expectMode, expectRoomMode, expectRevision });
    console.log(`Verified Proxion Web build ${outDir}: mode=${result.mode} roomMode=${result.roomMode} assets=${result.assets} revision=${result.revision || 'none'}`);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('verify-web-build.mjs')) {
    main().catch(err => { console.error(err.message); process.exit(1); });
}
