// Real-browser reload of a v4 stream recipient mid-transfer (R566-03). Uses the
// default OPFS sink, real IndexedDB cursors and real WebRTC. After a hard page
// reload the recipient must resume from the blocks already on disk, the sender
// must not resend them, and the finished file must hash to the offer's root.
// The control bridge is a transport double, as in smoke_direct_file_session.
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
if (!executable) skipSmoke('No Chromium configured for the stream reload smoke.');

const MiB = 1024 * 1024;
// PROXION_STREAM_RELOAD_BLOCKS raises the size (1 MiB blocks up to 2 GiB) for a
// large-file run; the recipient's peak JS heap is reported either way.
const BLOCKS = Math.max(12, Math.min(2048, Number(process.env.PROXION_STREAM_RELOAD_BLOCKS) || 24)), HOLD_AFTER = 8;
let heapPeak = 0;
const SEALED = process.env.PROXION_SMOKE_SEALED === '1';
const browsers = [], queue = [], errors = [], writes = [], sent = [];
let served, pages, step = 'build';

// Runs in a page: (re)creates that side's session over the shared IndexedDB.
async function setupSide({ offer, sender, holdAfter }) {
    window.sessionProbe?.session.dispose();
    const protocol = await import('./direct-file-protocol.js');
    const stream = await import('./direct-file-stream.js');
    const { createDirectFileStore } = await import('./direct-file-store.js');
    const { createDirectFileOutbox } = await import('./direct-file-outbox.js');
    const { createDirectFileSession } = await import('./direct-file-session.js');
    const self = sender ? offer.from : offer.to, peer = sender ? offer.to : offer.from, store = createDirectFileStore();
    const probe = window.sessionProbe = { protocol, stream, store, self, peer, writeOffsets: [], inPlace: null, held: false };
    const outbox = createDirectFileOutbox({
        getContext: () => ({ ready: true, peerVersion: 1, self, peer, epoch: 1 }), store,
        authorize: value => (value.kind === 'stream-offer' && value.eventId === offer.eventId) || probe.session.authorizes(value),
        sendProtected: ({ id, text, current }) => current() ? window.sessionProbePublish(id, text) : { accepted: false, id },
    });
    class CountingPC extends RTCPeerConnection {
        createDataChannel(label, options) {
            const ch = super.createDataChannel(label, options), nativeSend = ch.send.bind(ch);
            ch.send = data => {
                if (data instanceof ArrayBuffer && data.byteLength >= 16 && new DataView(data).getUint32(0) === 0x50584653) {
                    window.streamReloadSent(new DataView(data).getUint32(4));
                }
                nativeSend(data);
            };
            return ch;
        }
    }
    probe.session = createDirectFileSession({
        offer, self, authenticatedFrom: offer.from, rtcConfiguration: { iceServers: [] }, pqPeer: () => window.smokeSealed === true,
        PC: CountingPC, publish: outbox.publish, streamCursors: sender ? null : store.streams,
        loadStreamSource: sender ? async () => ({ source: window.streamProbeData.blob, manifest: window.streamProbeData.hashed }) : undefined,
        openStreamSink: sender ? undefined : async ({ startOffset }) => {
            const sink = await stream.createDiskStreamSink({ fileName: `${offer.transferId}-${offer.file.name}`, startOffset, expectedSize: offer.file.size });
            probe.inPlace = sink.inPlace === true;
            const write = sink.write.bind(sink);
            sink.write = async (offset, bytes) => {
                if (holdAfter !== null && probe.writeOffsets.length >= holdAfter) { probe.held = true; await new Promise(() => {}); }
                probe.writeOffsets.push(offset);
                return write(offset, bytes);
            };
            return sink;
        },
    });
    return true;
}

// Runs in a page: (re)creates a room direct-file controller for that member.
async function setupRoomSide({ offer, sender, holdAfter }) {
    window.roomProbe?.controller.stop();
    const stream = await import('./direct-file-stream.js');
    const { createDirectFileStore } = await import('./direct-file-store.js');
    const { createRoomDirectFiles } = await import('./room-direct-files.js');
    const self = sender ? offer.from : offer.to, peer = sender ? offer.to : offer.from;
    const store = createDirectFileStore();
    const probe = window.roomProbe = { self, peer, store, published: [], held: false, inPlace: null, writes: 0 };
    class CountingPC extends RTCPeerConnection {
        createDataChannel(label, options) {
            const ch = super.createDataChannel(label, options), nativeSend = ch.send.bind(ch);
            ch.send = data => {
                if (data instanceof ArrayBuffer && data.byteLength >= 16 && new DataView(data).getUint32(0) === 0x50584653) window.streamReloadSent(new DataView(data).getUint32(4));
                nativeSend(data);
            };
            return ch;
        }
    }
    probe.controller = createRoomDirectFiles({
        getSelf: () => self,
        getRoom: roomId => ({ roomId, verified: true, closed: false, owner: offer.from.webId, members: [offer.from.webId, offer.to.webId] }),
        getLiveSigners: webId => webId === offer.from.webId ? offer.from.deviceId : offer.to.deviceId,
        publishRoomOffer: async (_roomId, text) => { probe.published.push(text); return true; },
        sendPeerControl: async (_to, text) => window.roomReloadSend(text),
        streamCursors: store.streams,
        PC: CountingPC,
        rtcConfiguration: { iceServers: [] }, pqPeer: () => window.smokeSealed === true,
        openStreamSink: async ({ offer: roomOffer, startOffset }) => {
            const sink = await stream.createDiskStreamSink({ fileName: `${roomOffer.transferId}-${roomOffer.file.name}`, startOffset, expectedSize: roomOffer.file.size });
            probe.inPlace = sink.inPlace === true;
            const write = sink.write.bind(sink), committed = sink.committed?.bind(sink);
            sink.write = async (offset, bytes) => {
                if (holdAfter !== null && probe.writes >= holdAfter) { probe.held = true; await new Promise(() => {}); }
                probe.writes++;
                return write(offset, bytes);
            };
            if (committed) sink.committed = committed;
            return sink;
        },
    });
    return true;
}

try {
    served = await buildAndServeHttps(HERE, join(HERE, 'scripts/build-web.mjs'), { keepLocalPodCsp: true });
    if (!served) skipSmoke('HTTPS build unavailable.');
    const chrome = await puppeteer.launch({ executablePath: executable, headless: 'new', args: ['--no-sandbox', '--ignore-certificate-errors'] });
    browsers.push(chrome);
    // PROXION_DIRECT_FILE_FIREFOX runs the reloading recipient in Firefox.
    const firefox = process.env.PROXION_DIRECT_FILE_FIREFOX;
    if (firefox && !existsSync(firefox)) throw Error('Configured Firefox executable unavailable');
    const receiver = firefox ? await puppeteer.launch({ browser: 'firefox', executablePath: firefox, headless: true, acceptInsecureCerts: true }) : chrome;
    if (receiver !== chrome) browsers.push(receiver);
    pages = await Promise.all([chrome, receiver].map(async browser => (await browser.createBrowserContext()).newPage()));
    for (let index = 0; index < pages.length; index++) {
        const page = pages[index];
        page.on('pageerror', error => errors.push(error.message));
        page.on('request', request => { if (['POST', 'PUT', 'PATCH'].includes(request.method())) writes.push(request.method() + ' ' + request.url()); });
        await page.exposeFunction('sessionProbePublish', async (id, text) => { queue.push({ index: 1 - index, text }); return { accepted: true, id }; });
        await page.exposeFunction('streamReloadSent', blockIndex => { sent.push(blockIndex); });
        // PROXION_SMOKE_SEALED=1 runs both sessions through the post-quantum layer;
        // sealed frames hide block indices, so the sender-side count is skipped.
        if (SEALED) await page.evaluateOnNewDocument(() => { window.smokeSealed = true; });
        await page.exposeFunction('roomReloadSend', async text => { queue.push({ index: 1 - index, text, room: true }); return true; });
        await page.goto(served.origin, { waitUntil: 'networkidle2' });
    }
    let roomMode = false;
    const snapshots = () => Promise.all(pages.map(page => page.evaluate(() => window.sessionProbe?.session.snapshot() || null)));
    // CDP only: Firefox (BiDi) has no page metrics and throws synchronously.
    async function recipientMetrics() { try { return await pages[1].metrics(); } catch { return null; } }
    async function drainUntil(predicate, timeout = Math.max(30000, BLOCKS * 1000)) {
        const deadline = Date.now() + timeout;
        let rounds = 0;
        while (Date.now() < deadline) {
            if (rounds++ % 50 === 0) heapPeak = Math.max(heapPeak, (await recipientMetrics())?.JSHeapUsedSize || 0);
            while (queue.length) {
                const { index, text, room } = queue.shift();
                if (room) {
                    await pages[index].evaluate(text => window.roomProbe.controller.receiveControl(text, window.roomProbe.peer), text);
                    continue;
                }
                await pages[index].evaluate(async text => {
                    const probe = window.sessionProbe, value = probe.protocol.decodeDirectFileControl(text);
                    if (!value) throw Error('Invalid control from session');
                    return probe.session.receive(value, probe.peer);
                }, text);
            }
            if (await predicate(roomMode ? null : await snapshots())) return;
            await new Promise(r => setTimeout(r, 10));
        }
        if (roomMode) throw Error('Timed out: ' + JSON.stringify(await pages[1].evaluate(() => window.roomProbe.controller.list('room-reload'))));
        throw Error('Timed out: ' + JSON.stringify((await snapshots()).map(s => s && { role: s.role, phase: s.phase, reason: s.reason, bytes: s.bytes, startBlock: s.startBlock, route: s.route })));
    }

    step = 'offer';
    const offer = await pages[0].evaluate(async blocks => {
        const protocol = await import('./direct-file-protocol.js'), stream = await import('./direct-file-stream.js');
        const { ed25519PubToDid } = await import('./callsec.js');
        const self = { webId: 'https://pod.example/alice/profile/card#me', deviceId: ed25519PubToDid(new Uint8Array(32).fill(1)) };
        const peer = { webId: 'https://pod.example/bob/profile/card#me', deviceId: ed25519PubToDid(new Uint8Array(32).fill(2)) };
        const unit = new Uint8Array(1024 * 1024);
        for (let i = 0; i < unit.length; i++) unit[i] = (i * 31 + 7) & 0xff;
        const blob = new Blob(Array.from({ length: blocks }, (_, idx) => { const b = unit.slice(); b[0] = idx; b[1] = 0xee; return b; }), { type: 'application/zip' });
        const hashed = await stream.hashFileStream(blob);
        window.streamProbeData = { blob, hashed };
        const stamp = Date.now();
        return {
            v: 4, kind: 'stream-offer', eventId: crypto.randomUUID(), transferId: crypto.randomUUID(),
            conversationId: await protocol.directFileConversation(self, peer), from: self, to: peer, createdAt: stamp, expiresAt: stamp + 3600000,
            file: protocol.directStreamManifest({ name: 'reload.zip', mime: 'application/zip', size: blob.size,
                blockSize: hashed.blockSize, blockCount: hashed.blockCount, rootDigest: hashed.rootDigest, kind: 'file', spoiler: false }),
        };
    }, BLOCKS);
    await pages[0].evaluate(setupSide, { offer, sender: true, holdAfter: null });
    await pages[1].evaluate(setupSide, { offer, sender: false, holdAfter: HOLD_AFTER });

    step = 'first session';
    assert.equal(await pages[0].evaluate(() => window.sessionProbe.session.announce()), true);
    assert.equal(await pages[1].evaluate(() => window.sessionProbe.session.accept()), true);
    await drainUntil(async () => pages[1].evaluate(() => window.sessionProbe.held));
    const first = await pages[1].evaluate(async offer => ({
        inPlace: window.sessionProbe.inPlace,
        writes: window.sessionProbe.writeOffsets.length,
        cursor: (await window.sessionProbe.store.streams.load({ offer, self: window.sessionProbe.self }))?.nextBlock,
    }), offer);
    assert.equal(first.inPlace, true, 'The browser should select the in-place OPFS sink');
    assert.equal(first.writes, HOLD_AFTER);
    assert.equal(first.cursor, HOLD_AFTER);

    step = 'reload';
    queue.length = 0;
    await pages[1].reload({ waitUntil: 'networkidle2' });
    sent.length = 0;
    await pages[1].evaluate(setupSide, { offer, sender: false, holdAfter: null });
    assert.equal(await pages[1].evaluate(() => window.sessionProbe.session.accept()), true);
    const resumed = await pages[1].evaluate(() => window.sessionProbe.session.snapshot().startBlock);
    assert.equal(resumed, HOLD_AFTER, 'Resume must start at the first block not on disk');

    step = 'resumed session';
    heapPeak = 0;
    const resumedAt = Date.now();
    await drainUntil(states => states[0]?.delivered && states[1]?.received);
    const resumedMs = Date.now() - resumedAt;
    if (!SEALED) assert.ok(sent.length > 0 && Math.min(...sent) >= HOLD_AFTER, `Sender resent verified blocks: ${Math.min(...sent)}`);
    else assert.equal(await pages[1].evaluate(() => window.sessionProbe.session.snapshot().quantumSafe), true, 'Sealed run must use the post-quantum layer');
    const result = await pages[1].evaluate(async offer => {
        const probe = window.sessionProbe;
        const dir = await navigator.storage.getDirectory();
        const file = await (await dir.getFileHandle(`${offer.transferId}-${offer.file.name}`)).getFile();
        const hashed = await probe.stream.hashFileStream(file);
        return { size: file.size, root: hashed.rootDigest, writes: probe.writeOffsets.map(o => o / (1024 * 1024)) };
    }, offer);
    assert.equal(result.size, offer.file.size);
    assert.equal(result.root, offer.file.rootDigest, 'Reloaded download must hash to the offer root');
    assert.deepEqual(result.writes, Array.from({ length: BLOCKS - HOLD_AFTER }, (_, i) => HOLD_AFTER + i));
    assert.deepEqual(writes, []); assert.deepEqual(errors, []);
    step = 'orphan sweep';
    const sweep = await pages[1].evaluate(async offer => {
        const opfs = await import('./opfs-stream-sink.js');
        const dir = await navigator.storage.getDirectory();
        const orphan = `${crypto.randomUUID()}-left-behind.bin`;
        const writable = await (await dir.getFileHandle(orphan, { create: true })).createWritable();
        await writable.write(new Uint8Array(1234)); await writable.close();
        const before = await opfs.streamStorageUsage();
        const result = await opfs.sweepOrphanStreamFiles({ knownTransferIds: () => window.sessionProbe.store.streams.transferIds() });
        const exists = async name => { try { await dir.getFileHandle(name); return true; } catch { return false; } };
        return { before: before.count, removed: result.removed, orphanGone: !await exists(orphan), keptFile: await exists(`${offer.transferId}-${offer.file.name}`), orphan };
    }, offer);
    assert.deepEqual(sweep.removed, [sweep.orphan]);
    assert.equal(sweep.orphanGone, true);
    assert.equal(sweep.keptFile, true, 'The sweep must keep a file its cursor describes');
    assert.ok(sweep.before >= 2);
    console.log(`✓ ${SEALED ? 'sealed ' : ''}${BLOCKS} MiB DM stream survives a recipient reload after ${HOLD_AFTER} blocks in place, resumes at block ${resumed} and verifies (${MiB * BLOCKS} bytes)`);
    console.log(`  ${firefox ? 'Firefox' : 'Chromium'} recipient resumed ${BLOCKS - HOLD_AFTER} MiB in ${(resumedMs / 1000).toFixed(1)} s; peak JS heap ${heapPeak ? (heapPeak / MiB).toFixed(1) + ' MiB' : 'not reported by this browser'}`);

    step = 'room offer';
    roomMode = true; queue.length = 0; sent.length = 0;
    await pages[1].reload({ waitUntil: 'networkidle2' });
    for (let index = 0; index < 2; index++) await pages[index].evaluate(setupRoomSide, { offer, sender: index === 0, holdAfter: index === 1 ? HOLD_AFTER : null });
    const roomOffer = await pages[0].evaluate(async () => {
        const res = await window.roomProbe.controller.offerFile('room-reload', window.streamProbeData.blob, { name: 'room-reload.zip', mime: 'application/zip' });
        if (!res.ok || res.offer.mode !== 'stream') throw Error('Room stream offer failed: ' + res.reason);
        return { text: window.roomProbe.published.at(-1), offer: res.offer };
    });
    step = 'room first download';
    assert.equal(await pages[1].evaluate(async text => {
        await window.roomProbe.controller.receiveControl(text, window.roomProbe.peer);
        return (await window.roomProbe.controller.requestDownload(text)).ok;
    }, roomOffer.text), true);
    await drainUntil(async () => pages[1].evaluate(() => window.roomProbe.held));
    assert.equal(await pages[1].evaluate(() => window.roomProbe.inPlace), true);

    step = 'room reload';
    queue.length = 0;
    await pages[1].reload({ waitUntil: 'networkidle2' });
    sent.length = 0;
    await pages[1].evaluate(setupRoomSide, { offer, sender: false, holdAfter: null });
    assert.equal(await pages[1].evaluate(async ({ text, id }) => {
        await window.roomProbe.controller.receiveControl(text, window.roomProbe.peer);
        const res = await window.roomProbe.controller.requestDownload(text);
        return res.ok && window.roomProbe.controller.downloadStatus(id)?.bytes;
    }, { text: roomOffer.text, id: roomOffer.offer.transferId }), HOLD_AFTER * MiB, 'Room download must resume at the verified on-disk offset');
    step = 'room resumed download';
    await drainUntil(async () => pages[1].evaluate(id => window.roomProbe.controller.downloadStatus(id)?.phase === 'saved', roomOffer.offer.transferId));
    if (!SEALED) assert.ok(sent.length > 0 && Math.min(...sent) >= HOLD_AFTER, `Room sender resent verified blocks: ${Math.min(...sent)}`);
    const roomResult = await pages[1].evaluate(async offer => {
        const stream = await import('./direct-file-stream.js');
        const dir = await navigator.storage.getDirectory();
        const file = await (await dir.getFileHandle(`${offer.transferId}-${offer.file.name}`)).getFile();
        const cursor = await window.roomProbe.store.streams.load({ offer, self: window.roomProbe.self });
        return { size: file.size, root: (await stream.hashFileStream(file)).rootDigest, cursor };
    }, roomOffer.offer);
    assert.equal(roomResult.size, roomOffer.offer.file.size);
    assert.equal(roomResult.root, roomOffer.offer.file.rootDigest, 'Reloaded room download must hash to the offer root');
    assert.equal(roomResult.cursor?.completed, true, 'Completed room download keeps its saved marker');

    step = 'room saved after reload';
    await pages[1].reload({ waitUntil: 'networkidle2' });
    await pages[1].evaluate(setupRoomSide, { offer, sender: false, holdAfter: null });
    const savedView = await pages[1].evaluate(async ({ text, id }) => {
        await window.roomProbe.controller.receiveControl(text, window.roomProbe.peer);
        for (let i = 0; i < 100 && !window.roomProbe.controller.list('room-reload')[0]?.savedOnDevice; i++) await new Promise(r => setTimeout(r, 20));
        const item = window.roomProbe.controller.list('room-reload')[0];
        const file = await window.roomProbe.controller.readReceived(id);
        return { phase: item?.phase, saved: item?.savedOnDevice, size: file?.size };
    }, { text: roomOffer.text, id: roomOffer.offer.transferId });
    assert.deepEqual(savedView, { phase: 'saved', saved: true, size: roomOffer.offer.file.size });
    step = 'room remove saved copy';
    const removal = await pages[1].evaluate(async offer => {
        const res = await window.roomProbe.controller.removeReceived(offer.transferId);
        const dir = await navigator.storage.getDirectory();
        let present = true;
        try { await dir.getFileHandle(`${offer.transferId}-${offer.file.name}`); } catch { present = false; }
        return { ok: res.ok, present, phase: window.roomProbe.controller.list('room-reload')[0]?.phase };
    }, roomOffer.offer);
    assert.deepEqual(removal, { ok: true, present: false, phase: 'offered' });
    assert.deepEqual(writes, []); assert.deepEqual(errors, []);
    console.log(`✓ ${BLOCKS} MiB room stream survives a member reload after ${HOLD_AFTER} blocks and resumes automatically from the stored cursor, stays saved and readable after another reload, and can be removed from OPFS`);
} catch (error) { console.error(`✗ ${step}:`, error); process.exitCode = 1; }
finally {
    for (const browser of browsers) await browser.close();
    served?.server?.closeAllConnections?.();
    served?.server?.close();
    for (const dir of [served?.buildDir, served?.certDir]) if (dir) rmSync(dir, { recursive: true, force: true });
}
