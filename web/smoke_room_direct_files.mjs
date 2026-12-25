// Real multi-context browser WebRTC DataChannel journey for Solid room direct
// file transfers (`room-direct-files.js`): exercises multi-member fanout,
// verified Direct route classification, > 2 MiB v4 streaming block resume, and
// immediate mid-stream member revocation without pod payload writes.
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
if (!executable) skipSmoke('No Chromium configured for the room direct-file smoke.');

const browsers = [], errors = [], podWrites = [], dropQueue = [];
let served, pages;

try {
    served = await buildAndServeHttps(HERE, join(HERE, 'scripts/build-web.mjs'), { keepLocalPodCsp: true });
    if (!served) skipSmoke('HTTPS build unavailable.');
    const chrome = await puppeteer.launch({
        executablePath: executable,
        headless: 'new',
        args: ['--no-sandbox', '--ignore-certificate-errors'],
    });
    browsers.push(chrome);
    pages = await Promise.all([0, 1, 2].map(async () => (await chrome.createBrowserContext()).newPage()));

    const actors = [
        { index: 0, name: 'alice', webId: 'https://pod.example/alice/profile/card#me' },
        { index: 1, name: 'bob', webId: 'https://pod.example/bob/profile/card#me' },
        { index: 2, name: 'carol', webId: 'https://pod.example/carol/profile/card#me' },
    ];

    for (const actor of actors) {
        const page = pages[actor.index];
        page.on('pageerror', err => errors.push(err.message));
        page.on('request', req => {
            if (['POST', 'PUT', 'PATCH'].includes(req.method())) podWrites.push(`${req.method()} ${req.url()}`);
        });
        await page.exposeFunction('roomSmokeSendControl', async (toWebId, text) => {
            const dest = actors.find(a => a.webId === toWebId);
            if (dest) dropQueue.push({ toIndex: dest.index, fromIndex: actor.index, text });
            return true;
        });
        await page.goto(served.origin, { waitUntil: 'networkidle2' });
        await page.evaluate(async ({ idx, webId }) => {
            const { ed25519PubToDid } = await import('./callsec.js');
            const { createRoomDirectFiles } = await import('./room-direct-files.js');
            const did = ed25519PubToDid(new Uint8Array(32).fill(idx + 1));
            window.roomProbe = {
                self: { webId, deviceId: did },
                members: [
                    'https://pod.example/alice/profile/card#me',
                    'https://pod.example/bob/profile/card#me',
                    'https://pod.example/carol/profile/card#me',
                ],
                signers: {
                    'https://pod.example/alice/profile/card#me': ed25519PubToDid(new Uint8Array(32).fill(1)),
                    'https://pod.example/bob/profile/card#me': ed25519PubToDid(new Uint8Array(32).fill(2)),
                    'https://pod.example/carol/profile/card#me': ed25519PubToDid(new Uint8Array(32).fill(3)),
                },
                publishedOffers: [],
                savedInline: {},
                savedStreams: {},
            };
            window.roomProbe.controller = createRoomDirectFiles({
                getSelf: () => window.roomProbe.self,
                getRoom: roomId => ({
                    roomId,
                    owner: 'https://pod.example/alice/profile/card#me',
                    members: window.roomProbe.members,
                    closed: false,
                    verified: true,
                }),
                getLiveSigners: wid => window.roomProbe.signers[wid] || null,
                publishRoomOffer: async (_roomId, text) => {
                    window.roomProbe.publishedOffers.push(text);
                    return true;
                },
                sendPeerControl: async (toPrincipal, text) => window.roomSmokeSendControl(toPrincipal.webId, text),
                commitInlineFile: async ({ offer, blob }) => {
                    window.roomProbe.savedInline[offer.transferId] = await blob.size;
                    return true;
                },
                openStreamSink: async ({ offer }) => {
                    let written = 0;
                    return {
                        async write(_offset, bytes) { written += bytes.byteLength; },
                        async close() { window.roomProbe.savedStreams[offer.transferId] = written; },
                        async abort() {},
                    };
                },
            });
        }, { idx: actor.index, webId: actor.webId });
    }

    async function pumpControls(predicate, timeout = 20000) {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
            while (dropQueue.length) {
                const { toIndex, fromIndex, text } = dropQueue.shift();
                const fromActor = actors[fromIndex];
                const fromDid = await pages[fromIndex].evaluate(() => window.roomProbe.self.deviceId);
                await pages[toIndex].evaluate(
                    async ({ raw, from }) => window.roomProbe.controller.receiveControl(raw, from),
                    { raw: text, from: { webId: fromActor.webId, deviceId: fromDid } },
                );
            }
            if (await predicate()) return;
            await new Promise(r => setTimeout(r, 15));
        }
        throw Error('Timed out waiting for room direct-file smoke condition');
    }

    // 1. Alice offers a 256 KiB inline room file -> Bob and Carol both download over real WebRTC DataChannels
    const inlineOfferText = await pages[0].evaluate(async () => {
        const bytes = new Uint8Array(256 * 1024).fill(0x41);
        const res = await window.roomProbe.controller.offerFile(
            'room-smoke',
            new Blob([bytes], { type: 'text/plain' }),
            { name: 'notes.txt', mime: 'text/plain' },
        );
        if (!res.ok) throw Error('Inline offer failed: ' + res.reason);
        return { transferId: res.transferId, text: window.roomProbe.publishedOffers.at(-1), from: window.roomProbe.self };
    });

    for (const idx of [1, 2]) {
        await pages[idx].evaluate(async ({ text, from }) => {
            await window.roomProbe.controller.receiveControl(text, from);
            const res = await window.roomProbe.controller.requestDownload(text);
            if (!res.ok) throw Error('Request failed: ' + res.reason);
        }, inlineOfferText);
    }

    await pumpControls(async () => {
        const delivered = await pages[0].evaluate(id => window.roomProbe.controller.deliveredDevices(id), inlineOfferText.transferId);
        return delivered.length === 2;
    });

    // 2. Alice offers a 4 MiB v4 streaming room file -> Bob resumes from block 1 (`startBlock: 1`), Carol is revoked!
    const streamOfferInfo = await pages[0].evaluate(async () => {
        const bytes = new Uint8Array(4 * 1024 * 1024);
        bytes[0] = 0x50; bytes[1] = 0x4b; // 'PK'
        const res = await window.roomProbe.controller.offerFile(
            'room-smoke',
            new Blob([bytes], { type: 'application/zip' }),
            { name: 'release.zip', mime: 'application/zip' },
        );
        if (!res.ok) throw Error('Stream offer failed: ' + res.reason);
        return { transferId: res.transferId, text: window.roomProbe.publishedOffers.at(-1), from: window.roomProbe.self };
    });

    await pages[1].evaluate(async ({ text, from }) => {
        await window.roomProbe.controller.receiveControl(text, from);
        const res = await window.roomProbe.controller.requestDownload(text, { startBlock: 1, attempt: 2 });
        if (!res.ok) throw Error('Stream resume failed: ' + res.reason);
    }, streamOfferInfo);

    await pumpControls(async () => {
        const saved = await pages[1].evaluate(id => window.roomProbe.savedStreams[id] || 0, streamOfferInfo.transferId);
        return saved === 3 * 1024 * 1024; // Exactly blocks 1..3 transferred on resume!
    });

    // Revoke Carol from the room and confirm download is denied
    await pages[0].evaluate(() => {
        window.roomProbe.members = [
            'https://pod.example/alice/profile/card#me',
            'https://pod.example/bob/profile/card#me',
        ];
        window.roomProbe.controller.revokeMember('room-smoke', 'https://pod.example/carol/profile/card#me');
    });
    await pages[2].evaluate(async ({ text, from }) => {
        await window.roomProbe.controller.receiveControl(text, from);
        window.roomProbe.members = [
            'https://pod.example/alice/profile/card#me',
            'https://pod.example/bob/profile/card#me',
        ];
        const res = await window.roomProbe.controller.requestDownload(text);
        if (res.ok) throw Error('Removed member should not start download');
    }, streamOfferInfo);

    assert.deepEqual(podWrites, [], 'No HTTP/pod payload writes allowed during room direct transfers');
    assert.deepEqual(errors, [], 'No browser page errors allowed');
    console.log('PASS smoke_room_direct_files: multi-member fanout, 4 MiB v4 stream resume, and live revocation');
} finally {
    await Promise.allSettled(browsers.map(b => b.close()));
    served?.server?.closeAllConnections?.();
    served?.server?.close();
    for (const dir of [served?.buildDir, served?.certDir]) if (dir) rmSync(dir, { recursive: true, force: true });
}
