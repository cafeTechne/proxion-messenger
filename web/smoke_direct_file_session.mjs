// Real controller/outbox/IndexedDB/data-channel journey. The control bridge is
// a controlled transport double, not the app's authenticated Solid DM adapter.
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
if (!executable) skipSmoke('No Chromium configured for the direct-file session journey.');
const browsers = [], queue = [], texts = new Map(), errors = [], writes = [];
let served, pages, step = 'build';
try {
    served = await buildAndServeHttps(HERE, join(HERE, 'scripts/build-web.mjs'), { keepLocalPodCsp: true });
    if (!served) skipSmoke('HTTPS build unavailable.');
    const chrome = await puppeteer.launch({ executablePath: executable, headless: 'new', args: ['--no-sandbox', '--ignore-certificate-errors'] });
    browsers.push(chrome);
    const firefox = process.env.PROXION_DIRECT_FILE_FIREFOX;
    if (firefox && !existsSync(firefox)) throw Error('Configured Firefox executable unavailable');
    const receiver = firefox ? await puppeteer.launch({ browser: 'firefox', executablePath: firefox, headless: true, acceptInsecureCerts: true }) : chrome;
    if (receiver !== chrome) browsers.push(receiver);
    pages = await Promise.all([chrome, receiver].map(async browser => (await browser.createBrowserContext()).newPage()));
    let lostAckKind = null;
    for (let index = 0; index < pages.length; index++) {
        const page = pages[index];
        page.on('pageerror', error => errors.push(error.message));
        page.on('request', request => { if (['POST', 'PUT', 'PATCH'].includes(request.method())) writes.push(request.method() + ' ' + request.url()); });
        await page.exposeFunction('sessionProbePublish', async (id, text) => {
            const prior = texts.get(id); assert.ok(!prior || prior === text, 'Control retry must preserve exact text');
            if (!prior) { texts.set(id, text); queue.push({ index: 1 - index, text }); }
            if (index === 1 && lostAckKind && text.includes('"kind":"' + lostAckKind + '"')) {
                lostAckKind = null; return { accepted: false, id };
            }
            return { accepted: true, id };
        });
        await page.goto(served.origin, { waitUntil: 'networkidle2' });
    }
    async function drainUntil(predicate, timeout = 15000) {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
            while (queue.length) {
                const { index, text } = queue.shift();
                await pages[index].evaluate(async text => {
                    const probe = window.sessionProbe, value = probe.protocol.decodeDirectFileControl(text);
                    if (!value) throw Error('Invalid control from session');
                    return probe.session.receive(value, probe.peer);
                }, text);
            }
            const states = await Promise.all(pages.map(page => page.evaluate(() => window.sessionProbe.session.snapshot())));
            if (await predicate(states)) return states;
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        throw Error('Timed out: ' + JSON.stringify(await Promise.all(pages.map(page => page.evaluate(() => window.sessionProbe.session.snapshot())))));
    }
    async function prepare({ size = 180000, refuseStorage = false, holdSource = false } = {}) {
        queue.length = 0;
        const offer = await pages[0].evaluate(async size => {
            window.sessionProbe?.session.dispose();
            const protocol = await import('./direct-file-protocol.js'), { ed25519PubToDid } = await import('./callsec.js');
            const self = { webId: 'https://pod.example/alice/profile/card#me', deviceId: ed25519PubToDid(new Uint8Array(32).fill(1)) };
            const peer = { webId: 'https://pod.example/bob/profile/card#me', deviceId: ed25519PubToDid(new Uint8Array(32).fill(2)) };
            const blob = new Blob(['x'.repeat(size)], { type: 'text/plain' });
            const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))].map(byte => byte.toString(16).padStart(2, '0')).join('');
            const stamp = Date.now(), value = { v: 1, kind: 'offer', eventId: crypto.randomUUID(), transferId: crypto.randomUUID(),
                conversationId: await protocol.directFileConversation(self, peer), from: self, to: peer, createdAt: stamp, expiresAt: stamp + 3600000,
                file: { name: 'session.txt', mime: 'text/plain', size, digest, kind: 'file', spoiler: false } };
            window.sessionProbeSource = blob; return value;
        }, size);
        for (let index = 0; index < pages.length; index++) await pages[index].evaluate(async (offer, sender, refuseStorage, holdSource) => {
            window.sessionProbe?.session.dispose();
            const protocol = await import('./direct-file-protocol.js');
            const { createDirectFileStore } = await import('./direct-file-store.js');
            const { createDirectFileOutbox } = await import('./direct-file-outbox.js');
            const { createDirectFileSession } = await import('./direct-file-session.js');
            const self = sender ? offer.from : offer.to, peer = sender ? offer.to : offer.from, store = createDirectFileStore();
            const scope = protocol.directFileScope(self, peer), probe = window.sessionProbe = { protocol, store, scope, self, peer, refuseStorage, commits: 0, peakBuffer: 0, connections: [] };
            const sourceGate = holdSource ? new Promise(resolve => { probe.releaseSource = resolve; }) : Promise.resolve();
            if (sender) await store.retainSource(scope, offer.transferId, offer.file, window.sessionProbeSource);
            const outbox = createDirectFileOutbox({ getContext: () => ({ ready: true, peerVersion: 1, self, peer, epoch: 1 }), store,
                authorize: value => probe.session.authorizes(value),
                sendProtected: ({ id, text, current }) => current() ? window.sessionProbePublish(id, text) : { accepted: false, id } });
            navigator.mediaDevices.getUserMedia = () => { throw Error('Transfer requested microphone/camera'); };
            class ObservedConnection extends RTCPeerConnection {
                constructor(config) { super(config); probe.connections.push(this); }
                createDataChannel(label, options) {
                    const channel = super.createDataChannel(label, options), nativeSend = channel.send.bind(channel);
                    channel.send = data => { nativeSend(data); probe.peakBuffer = Math.max(probe.peakBuffer, channel.bufferedAmount); };
                    return channel;
                }
            }
            probe.session = createDirectFileSession({ offer, self, authenticatedFrom: offer.from, rtcConfiguration: { iceServers: [] },
                PC: ObservedConnection, publish: outbox.publish,
                loadSource: async ({ current }) => { await sourceGate; return (await store.source(scope, offer.transferId, current))?.blob; },
                commitReceived: async ({ offer: value, blob, sessionId, current }) => {
                    if (probe.refuseStorage) throw Error('Injected local quota refusal');
                    await store.retainSource(scope, value.transferId, value.file, blob, current); probe.commits++;
                    return { committed: true, transferId: value.transferId, offerEventId: value.eventId, sessionId, digest: value.file.digest, size: value.file.size };
                } });
        }, offer, index === 0, refuseStorage, holdSource && index === 0);
        assert.equal(await pages[0].evaluate(() => window.sessionProbe.session.announce()), true);
        return offer;
    }
    async function checkBytes(offer) {
        const result = await pages[1].evaluate(async transferId => {
            const probe = window.sessionProbe, source = await probe.store.source(probe.scope, transferId);
            return { text: await source.blob.text(), commits: probe.commits };
        }, offer.transferId);
        assert.equal(result.text, 'x'.repeat(offer.file.size)); assert.equal(result.commits, 1);
        const sender = await pages[0].evaluate(() => ({ peak: window.sessionProbe.peakBuffer,
            media: window.sessionProbe.connections.reduce((count, connection) => count + connection.getSenders().length + connection.getTransceivers().length, 0) }));
        assert.ok(sender.peak <= 65536, 'Actual browser send buffer must stay bounded'); assert.equal(sender.media, 0);
    }
    step = 'bounded byte flow and lost receipt acknowledgement';
    let offer = await prepare(); lostAckKind = 'receipt';
    assert.equal(await pages[1].evaluate(() => window.sessionProbe.session.accept()), true);
    let states = await drainUntil(states => states[0].delivered && states[1].received);
    assert.equal(states[1].receiptPending, true); await checkBytes(offer);
    assert.equal(await pages[1].evaluate(() => window.sessionProbe.session.retryReceipt()), true);
    assert.equal(await pages[1].evaluate(() => window.sessionProbe.session.snapshot().receiptPending), false);
    console.log('✓ Controller, durable outbox and real data channel preserve exact bytes and receipt identity after a lost metadata acknowledgement');

    step = 'recipient local storage refusal and retry';
    offer = await prepare({ refuseStorage: true });
    await pages[1].evaluate(() => window.sessionProbe.session.accept());
    states = await drainUntil(states => states[1].phase === 'waiting-storage');
    assert.equal(states[0].delivered, false); assert.equal(states[1].received, false);
    assert.equal(await pages[1].evaluate(async () => { window.sessionProbe.refuseStorage = false; return window.sessionProbe.session.retryCommit(); }), true);
    await drainUntil(states => states[0].delivered && states[1].received); await checkBytes(offer);
    console.log('✓ Receiver storage refusal retains verified bytes for explicit retry and publishes no premature completion');

    step = 'maximum file size and real browser backpressure';
    offer = await prepare({ size: 2 * 1024 * 1024 }); await pages[1].evaluate(() => window.sessionProbe.session.accept());
    await drainUntil(states => states[0].delivered && states[1].received); await checkBytes(offer);
    console.log('✓ Full 2 MiB file commits exactly once; the actual browser send buffer stays within 64 KiB and no media tracks exist');

    step = 'zero-byte file and local cancellation';
    offer = await prepare({ size: 0 }); await pages[1].evaluate(() => window.sessionProbe.session.accept());
    await drainUntil(states => states[0].delivered && states[1].received); await checkBytes(offer);
    await prepare(); assert.equal(await pages[1].evaluate(() => window.sessionProbe.session.decline()), true);
    states = await drainUntil(states => states.every(state => state.phase === 'declined'));
    assert.equal(states[0].delivered, false); assert.equal(states[1].received, false);
    await prepare({ holdSource: true }); await pages[1].evaluate(() => window.sessionProbe.session.accept());
    await drainUntil(states => states.every(state => state.phase === 'transferring'));
    lostAckKind = 'cancel';
    assert.equal(await pages[1].evaluate(() => window.sessionProbe.session.cancel()), false);
    states = await drainUntil(states => states.every(state => state.phase === 'cancelled'));
    assert.equal(states[0].delivered, false); assert.equal(states[1].received, false);
    assert.equal(states[1].endPending, true);
    assert.equal(await pages[1].evaluate(() => window.sessionProbe.session.cancel()), true);
    assert.equal(await pages[1].evaluate(() => window.sessionProbe.session.snapshot().endPending), false);
    await pages[0].evaluate(() => window.sessionProbe.releaseSource());
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(await pages[1].evaluate(() => window.sessionProbe.commits), 0);
    assert.deepEqual(writes, []); assert.deepEqual(errors, []);
    console.log('✓ Empty files, decline and cancellation keep exact completion semantics; no capture or HTTP attachment writes');

    step = 'v4 32 MiB streaming transfer, selected-route diagnostics and bounded JS heap';
    queue.length = 0;
    const streamOffer = await pages[0].evaluate(async () => {
        window.sessionProbe?.session.dispose();
        const protocol = await import('./direct-file-protocol.js');
        const stream = await import('./direct-file-stream.js');
        const { ed25519PubToDid } = await import('./callsec.js');
        const self = { webId: 'https://pod.example/alice/profile/card#me', deviceId: ed25519PubToDid(new Uint8Array(32).fill(1)) };
        const peer = { webId: 'https://pod.example/bob/profile/card#me', deviceId: ed25519PubToDid(new Uint8Array(32).fill(2)) };
        const totalSize = 32 * 1024 * 1024;
        const unit = new Uint8Array(1024 * 1024);
        for (let i = 0; i < unit.length; i++) unit[i] = (i * 13 + 5) & 0xff;
        const blob = new Blob(Array.from({ length: 32 }, (_, idx) => { const b = unit.slice(); b[0] = idx; return b; }), { type: 'application/zip' });
        const hashed = await stream.hashFileStream(blob);
        const stamp = Date.now();
        window.streamProbeData = { blob, hashed, heapBefore: performance.memory?.usedJSHeapSize || 0 };
        return {
            v: 4, kind: 'stream-offer', eventId: crypto.randomUUID(), transferId: crypto.randomUUID(),
            conversationId: await protocol.directFileConversation(self, peer),
            from: self, to: peer, createdAt: stamp, expiresAt: stamp + 3600000,
            file: protocol.directStreamManifest({
                name: 'large-stream.zip', mime: 'application/zip', size: totalSize,
                blockSize: hashed.blockSize, blockCount: hashed.blockCount, rootDigest: hashed.rootDigest,
                kind: 'file', spoiler: false,
            }),
        };
    });
    for (let index = 0; index < pages.length; index++) await pages[index].evaluate(async (offer, sender) => {
        window.sessionProbe?.session.dispose();
        const protocol = await import('./direct-file-protocol.js');
        const stream = await import('./direct-file-stream.js');
        const { createDirectFileStore } = await import('./direct-file-store.js');
        const { createDirectFileOutbox } = await import('./direct-file-outbox.js');
        const { createDirectFileSession } = await import('./direct-file-session.js');
        const self = sender ? offer.from : offer.to, peer = sender ? offer.to : offer.from, store = createDirectFileStore();
        const scope = protocol.directFileScope(self, peer);
        const probe = window.sessionProbe = {
            protocol, stream, store, scope, self, peer, peakBuffer: 0, peakHeapDelta: 0,
            heapBase: performance.memory?.usedJSHeapSize || 0,
            writtenBlocks: 0, writtenBytes: 0, closedSink: false, observedRoutes: new Set(),
        };
        const outbox = createDirectFileOutbox({
            getContext: () => ({ ready: true, peerVersion: 1, self, peer, epoch: 1 }), store,
            authorize: value => (value.kind === 'stream-offer' && value.eventId === offer.eventId) || probe.session.authorizes(value),
            sendProtected: ({ id, text, current }) => current() ? window.sessionProbePublish(id, text) : { accepted: false, id },
        });
        class ObservedStreamPC extends RTCPeerConnection {
            createDataChannel(label, options) {
                const ch = super.createDataChannel(label, options), nativeSend = ch.send.bind(ch);
                ch.send = data => {
                    nativeSend(data);
                    probe.peakBuffer = Math.max(probe.peakBuffer, ch.bufferedAmount);
                    const used = performance.memory?.usedJSHeapSize || 0;
                    if (used > probe.heapBase) probe.peakHeapDelta = Math.max(probe.peakHeapDelta, used - probe.heapBase);
                };
                return ch;
            }
        }
        probe.session = createDirectFileSession({
            offer, self, authenticatedFrom: offer.from, rtcConfiguration: { iceServers: [] },
            PC: ObservedStreamPC, publish: outbox.publish, streamCursors: store.streams,
            onState: snap => { if (snap.route !== 'unknown') probe.observedRoutes.add(snap.route); },
            loadStreamSource: sender ? async () => ({ source: window.streamProbeData.blob, manifest: window.streamProbeData.hashed }) : undefined,
            openStreamSink: sender ? undefined : async () => ({
                isOpfs: false,
                async write(_offset, bytes) {
                    probe.writtenBlocks++;
                    probe.writtenBytes += bytes.byteLength;
                    const used = performance.memory?.usedJSHeapSize || 0;
                    if (used > probe.heapBase) probe.peakHeapDelta = Math.max(probe.peakHeapDelta, used - probe.heapBase);
                },
                async close() { probe.closedSink = true; },
                async abort() {},
            }),
        });
    }, streamOffer, index === 0);
    assert.equal(await pages[0].evaluate(() => window.sessionProbe.session.announce()), true);
    assert.equal(await pages[1].evaluate(() => window.sessionProbe.session.accept()), true);
    await drainUntil(states => states[0].delivered && states[1].received, 30000);
    const streamStats = await Promise.all(pages.map(page => page.evaluate(async () => ({
        peakBuffer: window.sessionProbe.peakBuffer,
        peakHeapDelta: window.sessionProbe.peakHeapDelta,
        writtenBlocks: window.sessionProbe.writtenBlocks,
        writtenBytes: window.sessionProbe.writtenBytes,
        closedSink: window.sessionProbe.closedSink,
        routes: [...window.sessionProbe.observedRoutes],
        inlineCheckpointCount: (await window.sessionProbe.store.checkpoints.usage(window.sessionProbe.self)).count,
    }))));
    assert.ok(streamStats[0].peakBuffer <= 262144, `Stream send buffer exceeded 256 KiB: ${streamStats[0].peakBuffer}`);
    assert.equal(streamStats[1].writtenBlocks, 32);
    assert.equal(streamStats[1].writtenBytes, 32 * 1024 * 1024);
    assert.equal(streamStats[1].closedSink, true);
    assert.equal(streamStats[1].inlineCheckpointCount, 0);
    assert.ok(streamStats[0].routes.includes('direct') || streamStats[1].routes.includes('direct'), 'Expected verified direct route on loopback');
    assert.deepEqual(writes, []); assert.deepEqual(errors, []);
    console.log(`✓ 32 MiB v4 stream verified block-by-block over WebRTC (peak buffer=${streamStats[0].peakBuffer}B, receiver heap delta=${Math.round(streamStats[1].peakHeapDelta / 1024)}KiB, routes=${JSON.stringify(streamStats[0].routes)})`);
    console.log('SESSION PROBE PASSED: the protected application DM adapter and composer remain a separate integration step');
} catch (error) { console.error(`✗ ${step}:`, error); process.exitCode = 1; }
finally {
    for (const browser of browsers) await browser.close(); served?.server.close();
    for (const dir of [served?.buildDir, served?.certDir]) if (dir) rmSync(dir, { recursive: true, force: true });
}
