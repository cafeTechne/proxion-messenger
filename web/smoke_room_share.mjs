// Real-browser room copy sharing and failover. Three Chromium contexts are three
// room members with real WebRTC, OPFS and IndexedDB. Alice offers a stream; Bob
// downloads it and shares his copy; Alice goes offline; Carol asks the other
// members, only Bob answers, and Carol's file must hash to the offer root. Bob
// then forwards (re-offers) his saved copy and Carol downloads that too.
// The control bridge is a transport double, as in smoke_stream_reload.
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { buildAndServeHttps } from './scripts/e2e-signin.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)));
const executable = [process.env.PROXION_CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(existsSync);
if (!executable) skipSmoke('No Chromium configured for the room share smoke.');

const BLOCKS = 6;
const NAMES = ['alice', 'bob', 'carol'];
const browsers = [], queue = [], errors = [], writes = [], controls = [];
const offline = new Set();
let served, pages, step = 'build';

// Runs in a page: a room direct-file controller for one of three members.
async function setupMember({ index, room }) {
    const stream = await import('./direct-file-stream.js');
    const { createDirectFileStore } = await import('./direct-file-store.js');
    const { createRoomDirectFiles } = await import('./room-direct-files.js');
    const { ed25519PubToDid } = await import('./callsec.js');
    const members = ['alice', 'bob', 'carol'].map((name, i) => ({ webId: `https://pod.example/${name}/profile/card#me`, deviceId: ed25519PubToDid(new Uint8Array(32).fill(i + 1)) }));
    const self = members[index];
    const store = createDirectFileStore();
    const probe = window.shareProbe = { self, members, stream, published: [] };
    probe.controller = createRoomDirectFiles({
        getSelf: () => self,
        getRoom: roomId => ({ roomId, verified: true, closed: false, owner: members[0].webId, members: members.map(m => m.webId) }),
        getLiveSigners: webId => members.find(m => m.webId === webId)?.deviceId || null,
        publishRoomOffer: async (_roomId, text) => { probe.published.push(text); await window.shareSend(-1, text); return true; },
        sendPeerControl: async (to, text) => window.shareSend(members.findIndex(m => m.webId === to.webId), text),
        streamCursors: store.streams,
        rtcConfiguration: { iceServers: [] }, pqPeer: () => window.smokeSealed === true,
        openStreamSink: async ({ offer, startOffset }) => stream.createDiskStreamSink({ fileName: `${offer.transferId}-${offer.file.name}`, startOffset, expectedSize: offer.file.size }),
    });
    probe.room = room;
    return true;
}

try {
    served = await buildAndServeHttps(HERE, join(HERE, 'scripts/build-web.mjs'), { keepLocalPodCsp: true });
    if (!served) skipSmoke('HTTPS build unavailable.');
    const chrome = await puppeteer.launch({ executablePath: executable, headless: 'new', args: ['--no-sandbox', '--ignore-certificate-errors'] });
    browsers.push(chrome);
    pages = await Promise.all(NAMES.map(async () => (await chrome.createBrowserContext()).newPage()));
    for (let index = 0; index < pages.length; index++) {
        const page = pages[index];
        page.on('pageerror', error => errors.push(error.message));
        page.on('request', request => { if (['POST', 'PUT', 'PATCH'].includes(request.method())) writes.push(request.method() + ' ' + request.url()); });
        // to = -1 publishes to every other member (a room message); otherwise one member's inbox.
        await page.exposeFunction('shareSend', async (to, text) => {
            const kind = /"kind":"([a-z-]+)"/.exec(text)?.[1];
            controls.push({ from: NAMES[index], to: to < 0 ? 'room' : NAMES[to], kind });
            for (let target = 0; target < NAMES.length; target++) {
                if (target === index || (to >= 0 && target !== to) || offline.has(target)) continue;
                queue.push({ index: target, from: index, text });
            }
            return true;
        });
        // Production seals channels between capable devices; so does this smoke.
        await page.evaluateOnNewDocument(() => { window.smokeSealed = true; });
        await page.goto(served.origin, { waitUntil: 'networkidle2' });
        await page.evaluate(setupMember, { index, room: 'room-share' });
    }
    async function drainUntil(predicate, timeout = 30000) {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
            while (queue.length) {
                const { index, from, text } = queue.shift();
                await pages[index].evaluate((text, from) => window.shareProbe.controller.receiveControl(text, window.shareProbe.members[from]), text, from);
            }
            if (await predicate()) return;
            await new Promise(r => setTimeout(r, 10));
        }
        throw Error('Timed out: ' + JSON.stringify(await Promise.all(pages.map(p => p.evaluate(() => window.shareProbe.controller.list('room-share'))))));
    }
    const status = (index, id) => pages[index].evaluate(id => window.shareProbe.controller.downloadStatus(id)?.phase || null, id);

    step = 'offer';
    const offer = await pages[0].evaluate(async blocks => {
        const unit = new Uint8Array(1024 * 1024);
        for (let i = 0; i < unit.length; i++) unit[i] = (i * 17 + 3) & 0xff;
        const blob = new Blob(Array.from({ length: blocks }, (_, idx) => { const b = unit.slice(); b[0] = idx; return b; }), { type: 'application/zip' });
        window.shareProbe.blob = blob;
        const res = await window.shareProbe.controller.offerFile('room-share', blob, { name: 'shared.zip', mime: 'application/zip' });
        if (!res.ok || res.offer.mode !== 'stream') throw Error('Offer failed: ' + res.reason);
        return res.offer;
    }, BLOCKS);
    await drainUntil(async () => true);

    step = 'bob downloads and shares';
    assert.equal(await pages[1].evaluate(async offer => (await window.shareProbe.controller.requestDownload(offer)).ok, offer), true);
    await drainUntil(async () => await status(1, offer.transferId) === 'saved');
    const shared = await pages[1].evaluate(async id => {
        const c = window.shareProbe.controller;
        const file = await c.readReceived(id);
        return (await c.shareCopy(id, file)).ok;
    }, offer.transferId);
    assert.equal(shared, true);
    assert.equal(controls.filter(c => c.kind === 'room-source-lease').length, 0, 'Sharing must not announce anything');

    step = 'carol fails over to bob';
    offline.add(0);
    assert.equal(await pages[2].evaluate(async offer => (await window.shareProbe.controller.requestDownload(offer)).ok, offer), true);
    await drainUntil(async () => true);
    assert.equal(await status(2, offer.transferId), 'requesting');
    const asked = await pages[2].evaluate(id => window.shareProbe.controller.findSources(id), offer.transferId);
    assert.deepEqual(asked, { ok: true, asked: 1 }, 'Only Bob (not the offline sender, not Carol) is asked');
    await drainUntil(async () => await status(2, offer.transferId) === 'saved');
    const leases = controls.filter(c => c.kind === 'room-source-lease');
    assert.deepEqual(leases, [{ from: 'bob', to: 'carol', kind: 'room-source-lease' }]);
    const carolFile = await pages[2].evaluate(async offer => {
        const file = await window.shareProbe.controller.readReceived(offer.transferId);
        return { size: file?.size, root: file && (await window.shareProbe.stream.hashFileStream(file)).rootDigest };
    }, offer);
    assert.deepEqual(carolFile, { size: offer.file.size, root: offer.file.rootDigest });
    assert.equal(await pages[2].evaluate(id => window.shareProbe.controller.downloadStatus(id)?.quantumSafe, offer.transferId), true, 'Room transfer must be sealed');

    step = 'bob forwards his saved copy';
    const forwarded = await pages[1].evaluate(async id => {
        const c = window.shareProbe.controller;
        const file = await c.readReceived(id);
        const res = await c.offerFile('room-share', file, { name: 'forwarded.zip', mime: 'application/zip' });
        return res.ok ? res.offer : null;
    }, offer.transferId);
    assert.ok(forwarded && forwarded.transferId !== offer.transferId);
    assert.equal(forwarded.file.rootDigest, offer.file.rootDigest);
    await drainUntil(async () => true);
    assert.equal(await pages[2].evaluate(async offer => (await window.shareProbe.controller.requestDownload(offer)).ok, forwarded), true);
    await drainUntil(async () => await status(2, forwarded.transferId) === 'saved');

    step = 'stop sharing';
    await pages[1].evaluate(id => window.shareProbe.controller.stopSharing(id), offer.transferId);
    assert.equal(await pages[1].evaluate(id => window.shareProbe.controller.list('room-share').find(i => i.offer.transferId === id).sharing, offer.transferId), false);

    assert.deepEqual(writes, []); assert.deepEqual(errors, []);
    console.log(`✓ ${BLOCKS} MiB room stream, sealed post-quantum: a member shares their saved copy without announcing it, a downloader whose sender went offline asks once and finishes from that member's copy (verified root), and the copy forwards as a new offer`);
} catch (error) { console.error(`✗ ${step}:`, error); process.exitCode = 1; }
finally {
    for (const browser of browsers) await browser.close();
    served?.server?.closeAllConnections?.();
    served?.server?.close();
    for (const dir of [served?.buildDir, served?.certDir]) if (dir) rmSync(dir, { recursive: true, force: true });
}
