// Protocol interoperability probe, not the application attachment UI. Two real
// browser contexts negotiate data-only SDP, transfer bytes, and retain them
// locally. The application DM signaling adapter is a later integration step.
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
if (!executable) skipSmoke('No Chromium configured for the direct-file protocol probe.');
let served, browser, step = 'build';
const browsers = [];
try {
    served = await buildAndServeHttps(HERE, join(HERE, 'scripts/build-web.mjs'), { keepLocalPodCsp: true });
    if (!served) skipSmoke('HTTPS build unavailable.');
    browser = await puppeteer.launch({ executablePath: executable, headless: 'new', args: ['--no-sandbox', '--ignore-certificate-errors'] });
    browsers.push(browser);
    const firefox = process.env.PROXION_DIRECT_FILE_FIREFOX;
    if (firefox && !existsSync(firefox)) throw Error('Configured Firefox executable is unavailable');
    const receiverBrowser = firefox ? await puppeteer.launch({ browser: 'firefox', executablePath: firefox, headless: true, acceptInsecureCerts: true }) : browser;
    if (receiverBrowser !== browser) browsers.push(receiverBrowser);
    const pages = await Promise.all([browser, receiverBrowser].map(async instance => (await instance.createBrowserContext()).newPage()));
    const errors = [], writes = [];
    for (const page of pages) {
        page.on('pageerror', error => errors.push(error.message));
        page.on('request', request => { if (['POST', 'PUT', 'PATCH'].includes(request.method())) writes.push({ url: request.url(), method: request.method() }); });
        await page.goto(served.origin, { waitUntil: 'networkidle2' });
    }
    const file = await pages[0].evaluate(async () => {
        const protocol = await import('./direct-file-protocol.js'), { createDirectFileStore } = await import('./direct-file-store.js');
        const { ed25519PubToDid } = await import('./callsec.js');
        const self = { webId: 'https://pod.example/alice/profile/card#me', deviceId: ed25519PubToDid(new Uint8Array(32).fill(1)) };
        const peer = { webId: 'https://pod.example/bob/profile/card#me', deviceId: ed25519PubToDid(new Uint8Array(32).fill(2)) };
        const blob = new Blob(['direct file channel proof '.repeat(6000)], { type: 'text/plain' });
        const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))].map(byte => byte.toString(16).padStart(2, '0')).join('');
        const fileOffer = { v: 1, kind: 'offer', eventId: crypto.randomUUID(), transferId: crypto.randomUUID(),
            conversationId: await protocol.directFileConversation(self, peer), from: self, to: peer,
            createdAt: Date.now(), expiresAt: Date.now() + 3600000,
            file: { name: 'proof.txt', mime: 'text/plain', size: blob.size, digest, kind: 'file', spoiler: false } };
        const store = createDirectFileStore(); await store.retainSource(protocol.directFileScope(self, peer), fileOffer.transferId, fileOffer.file, blob);
        window.fileProbe = { protocol, fileOffer, blob, candidates: [], store };
        return fileOffer;
    });
    step = 'data-only negotiation';
    const sessionId = crypto.randomUUID();
    for (let index = 0; index < pages.length; index++) await pages[index].evaluate(async (fileOffer, sender, sessionId) => {
        const protocol = await import('./direct-file-protocol.js');
        const { createDirectFileStore } = await import('./direct-file-store.js');
        const probe = window.fileProbe ||= { protocol, fileOffer, store: createDirectFileStore(), candidates: [] };
        navigator.mediaDevices.getUserMedia = () => { throw Error('A data-only transfer must not request capture'); };
        probe.sender = sender; probe.sessionId = sessionId;
        const pc = probe.pc = new RTCPeerConnection({ iceServers: [] });
        pc.onicecandidate = event => { if (event.candidate) probe.candidates.push(event.candidate.toJSON()); };
        if (sender) probe.channel = pc.createDataChannel('proxion-direct-file-v1', { ordered: true });
        else pc.ondatachannel = event => {
            const channel = probe.channel = event.channel; channel.binaryType = 'arraybuffer';
            const parts = []; let length = 0;
            channel.onmessage = async message => {
                try {
                    const bytes = new Uint8Array(message.data); length += bytes.length; parts.push(bytes);
                    if (length > fileOffer.file.size) throw Error('Unexpected extra file bytes');
                    if (length !== fileOffer.file.size) return;
                    const blob = new Blob(parts, { type: fileOffer.file.mime });
                    await probe.store.retainSource(protocol.directFileScope(fileOffer.to, fileOffer.from), fileOffer.transferId, fileOffer.file, blob);
                    probe.saved = await (await probe.store.source(protocol.directFileScope(fileOffer.to, fileOffer.from), fileOffer.transferId)).blob.text();
                } catch (error) { probe.error = error.message; }
            };
        };
    }, file, index === 0, sessionId);
    const description = async (page, type) => page.evaluate(async type => {
        const probe = window.fileProbe, pc = probe.pc;
        await pc.setLocalDescription(type === 'offer' ? await pc.createOffer() : await pc.createAnswer());
        const stamp = Date.now();
        const descriptionControl = { ...probe.fileOffer, kind: 'signal', eventId: crypto.randomUUID(), offerEventId: probe.fileOffer.eventId,
            sessionId: probe.sessionId, createdAt: stamp, expiresAt: stamp + 120000,
            signal: { kind: 'description', type, sdp: pc.localDescription.sdp } };
        delete descriptionControl.file;
        if (type === 'answer') [descriptionControl.from, descriptionControl.to] = [descriptionControl.to, descriptionControl.from];
        if (!probe.protocol.directFileControl(descriptionControl)) {
            const lines = pc.localDescription.sdp.split(/\r?\n/).filter(Boolean).map(line => line.startsWith('a=') ? line.split(':')[0] : line.startsWith('m=') ? line : line.split('=')[0]);
            throw Error('Unsupported ' + type + ' SDP structure: ' + JSON.stringify(lines));
        }
        return probe.protocol.decodeDirectFileControl(probe.protocol.encodeDirectFileControl(descriptionControl)).signal;
    }, type);
    const offer = await description(pages[0], 'offer');
    await pages[1].evaluate(offer => window.fileProbe.pc.setRemoteDescription(offer), { type: offer.type, sdp: offer.sdp });
    const answer = await description(pages[1], 'answer');
    await pages[0].evaluate(answer => window.fileProbe.pc.setRemoteDescription(answer), { type: answer.type, sdp: answer.sdp });
    for (const page of pages) await page.waitForFunction(() => window.fileProbe.pc.iceGatheringState === 'complete', { polling: 100 });
    for (let index = 0; index < 2; index++) {
        const candidates = await pages[index].evaluate(() => window.fileProbe.candidates.map(candidate => {
            const probe = window.fileProbe, stamp = Date.now(), control = { ...probe.fileOffer, kind: 'signal', eventId: crypto.randomUUID(), offerEventId: probe.fileOffer.eventId,
                sessionId: probe.sessionId, createdAt: stamp, expiresAt: stamp + 120000, signal: { kind: 'candidate', ...candidate } };
            delete control.file;
            if (!probe.sender) [control.from, control.to] = [control.to, control.from];
            return probe.protocol.decodeDirectFileControl(probe.protocol.encodeDirectFileControl(control)).signal;
        }));
        for (const candidate of candidates) await pages[1 - index].evaluate(candidate => {
            const { kind, ...ice } = candidate; return window.fileProbe.pc.addIceCandidate(ice);
        }, candidate);
    }
    await Promise.all(pages.map(page => page.waitForFunction(() => window.fileProbe.channel?.readyState === 'open', { polling: 100 })));
    step = 'byte transfer and durable local receive';
    await pages[0].evaluate(async () => {
        const probe = window.fileProbe, channel = probe.channel, bytes = new Uint8Array(await probe.blob.arrayBuffer());
        channel.bufferedAmountLowThreshold = 65536;
        for (let offset = 0; offset < bytes.length; offset += 16384) {
            while (channel.bufferedAmount > 65536) await new Promise(resolve => channel.addEventListener('bufferedamountlow', resolve, { once: true }));
            channel.send(bytes.slice(offset, offset + 16384));
        }
    });
    await pages[1].waitForFunction(() => window.fileProbe.saved || window.fileProbe.error, { polling: 100 });
    assert.equal(await pages[1].evaluate(() => window.fileProbe.error || window.fileProbe.saved), 'direct file channel proof '.repeat(6000));
    assert.deepEqual(writes, []); assert.deepEqual(errors, []);
    console.log('✓ Real data-only SDP/candidates satisfy the metadata codec; exact bytes travel by data channel and commit to local IndexedDB');
    console.log('✓ No microphone/camera access or HTTP attachment writes; application DM routing remains a separate milestone');
} catch (error) { console.error(`✗ ${step}:`, error); process.exitCode = 1; }
finally {
    for (const instance of browsers) await instance.close(); served?.server.close();
    for (const dir of [served?.buildDir, served?.certDir]) if (dir) rmSync(dir, { recursive: true, force: true });
}
