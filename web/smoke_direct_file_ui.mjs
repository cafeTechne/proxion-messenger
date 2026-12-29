// Actual signed-in composer and offer cards. No injected session or send API.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { startCss, provisionAccount } from './scripts/css-harness.mjs';
import { buildAndServeHttps, signIn } from './scripts/e2e-signin.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)));
const executable = [process.env.PROXION_CHROME, '/usr/bin/chromium', '/usr/bin/google-chrome'].filter(Boolean).find(existsSync);
if (!executable) skipSmoke('No Chromium configured for the direct file UI journey.');
const temp = mkdtempSync(join(tmpdir(), 'proxion-direct-ui-'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const errors = [], writes = [], identityReads = [];
let css, served, browser, pages = [], step = 'production default build';
const row = id => `[data-direct-transfer="${id}"]`;
async function showSidebar(page) {
    if (await page.evaluate(() => innerWidth <= 768 && !document.getElementById('sidebar').classList.contains('active'))) {
        await page.click('#menu-toggle');
        await page.waitForFunction(() => document.getElementById('sidebar').getBoundingClientRect().left >= 0);
    }
}
async function privacy(page) {
    await page.bringToFront(); await showSidebar(page); await page.click('#settings-btn');
    await page.waitForSelector('#settings-modal', { visible: true });
    if (await page.$eval('[data-settings-target="settings-sec-privacy"]', el => el.getBoundingClientRect().width > 0)) await page.click('[data-settings-target="settings-sec-privacy"]');
}
async function closePrivacy(page) {
    await page.keyboard.press('Escape');
    if (await page.evaluate(() => innerWidth <= 768 && document.getElementById('sidebar').classList.contains('active'))) {
        await page.mouse.click(page.viewport().width - 4, 20);
        await page.waitForFunction(() => document.getElementById('sidebar').getBoundingClientRect().right <= 1);
    }
}
async function historyPreference(page, enabled) {
    await page.focus('#settings-dm-history-toggle');
    if (await page.$eval('#settings-dm-history-toggle', el => el.checked) !== enabled) await page.keyboard.press('Space');
    await page.waitForFunction(enabled => document.getElementById('settings-dm-history-toggle').checked === enabled, {}, enabled);
}
async function ready(page) {
    await page.waitForFunction(() => !!window.proxionDirectFiles && !!window.proxionWebDm, { timeout: 30000 });
    await page.evaluate(() => { if (!window.captureAudit) {
        window.captureAudit = { calls: 0 };
        const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = (...args) => { window.captureAudit.calls++; return capture(...args); };
    } });
}
async function pump(check, timeout = 35000) {
    const until = Date.now() + timeout;
    while (Date.now() < until) {
        await Promise.all(pages.map(page => page.evaluate(() => window.proxionWebDm.drainOnce())));
        if (await check()) return;
        await sleep(100);
    }
    throw Error('UI condition timed out');
}
async function open(page, peer) {
    await page.waitForFunction(peer => !!document.getElementById('nav-' + peer), {}, peer);
    await page.bringToFront();
    await page.evaluate(peer => document.getElementById('nav-' + peer).querySelector('.dm-item-body').click(), peer);
    await page.waitForFunction(peer => document.getElementById('nav-' + peer)?.classList.contains('active'), {}, peer);
    await page.waitForFunction(() => innerWidth > 768 || document.getElementById('sidebar').getBoundingClientRect().right <= 1);
}
async function choose(page, name, bytes, mime = 'text/plain', admitted = true) {
    const path = join(temp, name); writeFileSync(path, bytes);
    await page.bringToFront();
    await page.$$eval('.toast__close', buttons => buttons.forEach(button => button.click()));
    if (!await page.$eval('#attach-btn', el => el.getBoundingClientRect().width > 0)) {
        await page.evaluate(() => {
            window.moreClickAudit = [];
            document.addEventListener('click', event => { const target = event.target; queueMicrotask(() => window.moreClickAudit.push({
                id: target.id, tag: target.tagName, className: typeof target.className === 'string' ? target.className : '',
                prevented: event.defaultPrevented, checked: document.getElementById('compose-more-toggle').checked })); }, { once: true, capture: true });
        });
        await page.click('label[for="compose-more-toggle"]');
        await page.waitForFunction(() => document.getElementById('compose-more-toggle').checked);
    }
    const chooser = page.waitForFileChooser(); await page.click('#attach-btn'); await (await chooser).accept([path]);
    await page.waitForSelector('#file-confirm-modal', { visible: true }); await page.click('#file-confirm-ok');
    if (await page.$eval('#compose-more-toggle', el => el.checked)) await page.click('label[for="compose-more-toggle"]');
    if (!admitted) return;
    await page.waitForFunction(name => [...document.querySelectorAll('[data-direct-transfer]')].some(el => el.querySelector('strong')?.textContent === name), {}, name);
    // The picker derives MIME from the actual file, rather than fixture metadata.
    const item = await page.evaluate(name => window.proxionDirectFiles.list(document.querySelector('#dm-list li.active').id.slice(4))
        .find(item => item.offer.file.name === name), name);
    assert.equal(item.offer.file.mime, mime); return item.offer;
}
async function items(page, peer) { return page.evaluate(peer => window.proxionDirectFiles.list(peer), peer); }
async function receivedOffer(page, peer, id) {
    await pump(async () => (await items(page, peer)).some(item => item.offer.transferId === id));
    await open(page, peer); await page.waitForSelector(row(id) + ' [data-direct-action="accept"]:not([hidden])');
}
async function clickAction(page, id, action) {
    await page.bringToFront(); await page.$$eval('.toast__close', buttons => buttons.forEach(button => button.click()));
    const selector = row(id) + ` [data-direct-action="${action}"]:not([hidden])`;
    await page.waitForSelector(selector, { visible: true });
    await page.waitForFunction(selector => { const button = document.querySelector(selector); return button && !button.disabled && button.getAttribute('aria-disabled') !== 'true'; }, {}, selector);
    await page.focus(selector); await page.keyboard.press('Enter');
}
async function release(page, id, confirm = true) {
    await clickAction(page, id, 'release'); await page.waitForSelector('#confirm-modal', { visible: true });
    await page.click(confirm ? '#confirm-ok' : '#confirm-cancel'); await page.waitForSelector('#confirm-modal', { hidden: true });
    if (confirm) await page.waitForFunction(id => document.querySelector(`[data-direct-transfer="${id}"] [data-direct-action="release"]`)?.hidden, {}, id);
}
async function reselect(page, id, bytes, name = 'original.bin') {
    const path = join(temp, name); writeFileSync(path, bytes);
    const picker = page.waitForFileChooser(); await clickAction(page, id, 'reselect'); await (await picker).accept([path]);
}
async function usage(page, peer, count) {
    await page.waitForFunction(async ({ peer, count }) => (await window.proxionDirectFiles.usage(peer)).count === count, {}, { peer, count });
    await page.waitForFunction(count => document.getElementById('direct-file-storage')?.textContent.includes('send again: ' + count + ' ('), {}, count);
}
async function delivered(sender, receiver, senderPeer, receiverPeer, id) {
    await pump(async () => (await items(sender, senderPeer)).some(item => item.offer.transferId === id && item.delivered && item.historySaved)
        && (await items(receiver, receiverPeer)).some(item => item.offer.transferId === id && item.received && item.historySaved));
    for (const [page, expected] of [[sender, 'Delivered'], [receiver, 'Saved']]) {
        await page.waitForFunction(({ id, expected }) => document.querySelector(`[data-direct-transfer="${id}"] .direct-file-status`)?.textContent.startsWith(expected), {}, { id, expected });
        assert.equal(await page.evaluate(id => [...document.querySelectorAll(`[data-direct-transfer="${id}"] button[hidden]`)]
            .every(button => button.getBoundingClientRect().width === 0), id), true, 'Unavailable transfer actions stay hidden under the button styles');
    }
}
async function exactHistory(page, offer) {
    const actual = await page.evaluate(async id => {
        const message = await (await import('./dmhistory.js')).dmHistoryGet(id), file = message?.file;
        if (typeof file?.data_b64 !== 'string') return null;
        const bytes = Uint8Array.from(atob(file.data_b64), character => character.charCodeAt(0));
        return { size: bytes.length, digest: [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(n => n.toString(16).padStart(2, '0')).join(''), kind: file._directKind };
    }, offer.transferId);
    assert.deepEqual(actual, { size: offer.file.size, digest: offer.file.digest, kind: offer.file.kind });
}
async function forward(page, id, peer) {
    const selector = `[id="msg-${id}"]`;
    await page.waitForSelector(selector, { visible: true }); await page.bringToFront(); await page.focus(selector);
    await page.keyboard.down('Shift'); await page.keyboard.press('F10'); await page.keyboard.up('Shift');
    await page.waitForSelector('#ctx-forward', { visible: true });
    await page.waitForFunction(() => document.getElementById('ctx-menu').contains(document.activeElement));
    await page.focus('#ctx-forward'); await page.keyboard.press('Enter');
    await page.waitForSelector('#forward-modal', { visible: true });
    await page.waitForFunction(() => document.getElementById('forward-modal').contains(document.activeElement));
    const target = `[data-forward-thread-id="${peer}"]`;
    await page.focus(target); await page.keyboard.press('Enter'); await page.waitForSelector('#forward-modal', { hidden: true });
}
async function accessible(page) {
    // Check the settled panel: a button leaving its busy state fades in over a
    // short opacity transition, and axe would measure the partial contrast.
    await page.waitForFunction(() => !(document.getElementById('direct-file-transfers')?.getAnimations({ subtree: true }) || [])
        .some(animation => animation.playState === 'running'));
    await page.evaluate(readFileSync(join(HERE, 'node_modules/axe-core/axe.min.js'), 'utf8'));
    const violations = await page.evaluate(async () => (await window.axe.run('#direct-file-transfers', {
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
    })).violations.map(v => ({ id: v.id, nodes: v.nodes.map(n => n.target) })));
    assert.deepEqual(violations, []);
}
try {
    delete process.env.PROXION_DIRECT_FILES;
    delete process.env.PROXION_ROOM_DIRECT_FILES;
    served = await buildAndServeHttps(HERE, join(HERE, 'scripts/build-web.mjs'), { keepLocalPodCsp: true });
    if (!served) skipSmoke('Local HTTPS build unavailable.');
    const build = JSON.parse(readFileSync(join(served.buildDir, 'build-info.json'), 'utf8'));
    assert.deepEqual(build.features.browserDmAttachments, { policyVersion: 1, mode: 'direct' });
    assert.deepEqual(build.features.browserRoomAttachments, { policyVersion: 1, mode: 'direct' });
    const html = readFileSync(join(served.buildDir, 'index.html'), 'utf8');
    assert.ok(html.includes('<meta name="proxion-direct-files" content="1">'));
    assert.ok(html.includes('<meta name="proxion-room-direct-files" content="1">'));
    assert.ok(!html.includes('name="proxion-legacy-dm-media-fixture"'));
    css = await startCss({ allowSelfSignedClientId: true }).catch(() => null);
    if (!css) skipSmoke('Local Solid server unavailable.');
    const stamp = Date.now();
    const accounts = await Promise.all(['ui-a', 'ui-b'].map(label => provisionAccount(css.url,
        { email: `${label}-${stamp}@test.example`, password: 'pw-12345678', label })));
    browser = await puppeteer.launch({ executablePath: executable, headless: 'new', args: ['--no-sandbox', '--ignore-certificate-errors',
        '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
    pages = await Promise.all(accounts.map(async () => {
        const page = await (await browser.createBrowserContext()).newPage();
        await page.setViewport(process.env.PROXION_DIRECT_FILE_MOBILE === '1' ? { width: 390, height: 844, isMobile: true, hasTouch: true } : { width: 1280, height: 900 }); return page;
    }));
    for (const page of pages) {
        // Direct-file channels between these accounts are sealed (post-quantum
        // layer), so chunk indices are read from the plaintext the layer encrypts:
        // the holder's frames carry a one-byte associated-data tag of 1.
        await page.evaluateOnNewDocument(() => {
            // Steps call proxionForgetTransfers() themselves; the app's own cleanup
            // timer would otherwise fire 60 s after each reload, mid-step.
            window.__proxionNoTransferCleanupTimer = true;
            // Both browsers are on this machine: no outside STUN server is asked.
            const Peer = window.RTCPeerConnection;
            window.RTCPeerConnection = class extends Peer { constructor(config) { super({ ...config, iceServers: [] }); } };
            const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
            crypto.subtle.encrypt = (algorithm, key, data) => {
                try {
                    const aad = algorithm?.additionalData && new Uint8Array(algorithm.additionalData);
                    if (aad?.length === 1 && aad[0] === 1) { window.sealedFrames = (window.sealedFrames || 0) + 1; window.sealedTap?.(new Uint8Array(data)); }
                } catch { /* Observation only. */ }
                return encrypt(algorithm, key, data);
            };
            // Raw-channel classification: handshake messages always pass.
            window.frameKind = data => {
                if (!(data instanceof ArrayBuffer) || data.byteLength < 4) return typeof data === 'string' ? 'text' : 'other';
                const magic = new DataView(data).getUint32(0);
                return magic === 0x50585131 || magic === 0x50585132 ? 'handshake' : magic === 0x50584531 ? 'sealed' : 'chunk';
            };
            window.plainChunk = plain => plain[0] === 0 && plain.length >= 13 ? { index: new DataView(plain.buffer, plain.byteOffset + 1).getUint32(4), bytes: plain.length - 13 } : null;
            // Failure report only: what each peer connection did, in order.
            const RealPC = window.RTCPeerConnection;
            if (typeof RealPC === 'function') {
                const trace = window.rtcTrace = [];
                const log = (...entry) => { trace.push([Math.round(performance.now()), ...entry]); if (trace.length > 160) trace.shift(); };
                const short = sdp => typeof sdp === 'string' ? sdp.length + ':' + (sdp.match(/a=ice-ufrag:(\S+)/)?.[1] || '') : '';
                let count = 0;
                window.RTCPeerConnection = new Proxy(RealPC, { construct(Target, args) {
                    const pc = new Target(...args), id = ++count; log(id, 'new');
                    pc.addEventListener('connectionstatechange', () => log(id, 'conn', pc.connectionState));
                    pc.addEventListener('iceconnectionstatechange', () => log(id, 'ice', pc.iceConnectionState));
                    pc.addEventListener('signalingstatechange', () => log(id, 'sig', pc.signalingState));
                    pc.addEventListener('datachannel', event => log(id, 'datachannel', event.channel.label.slice(0, 60), event.channel.protocol));
                    for (const name of ['createDataChannel', 'setRemoteDescription', 'setLocalDescription', 'addIceCandidate', 'close']) {
                        const call = pc[name].bind(pc);
                        pc[name] = (...callArgs) => {
                            const first = callArgs[0];
                            log(id, name, typeof first === 'string' ? first.slice(0, 60) : first?.type || (first?.candidate ? 'candidate' : ''), short(first?.sdp));
                            const result = call(...callArgs);
                            if (result && typeof result.catch === 'function') result.catch(error => log(id, name + ' rejected', String(error?.message || error).slice(0, 120)));
                            return result;
                        };
                    }
                    return pc;
                } });
            }
        });
        page.on('console', message => { if (['warning', 'error'].includes(message.type())) (page.consoleTail ||= []).push(message.text().slice(0, 240)); });
        page.on('pageerror', error => errors.push(error.message));
        page.on('response', response => {
            if (/\/proxion\/identity\/(?:signer|x25519-pub)\.json$/.test(response.url()))
                identityReads.push({ account: pages.indexOf(page), method: response.request().method(), url: response.url(), status: response.status() });
        });
        page.on('request', request => {
            if (request.url().startsWith(css.url) && request.url().includes('/proxion/') && ['POST', 'PUT', 'PATCH'].includes(request.method()))
                writes.push({ url: request.url(), method: request.method(), body: request.postData() || '' });
        });
    }
    step = 'sign-in and published capabilities';
    for (let i = 0; i < pages.length; i++) {
        await signIn(pages[i], { appOrigin: served.origin, cssUrl: css.url, cookies: accounts[i].cookies, name: `File UI ${i}` }); await ready(pages[i]);
        await pages[i].evaluate(() => (window.proxionAppStorage || localStorage).setItem('proxion_dm_pod_archive', '1'));
        await pages[i].waitForFunction(async () => {
            const { solidSession } = await import('./auth.js'), { peerPodRootFromWebId } = await import('./webdm.js'), { myX25519PubB64u } = await import('./e2e.js');
            const root = peerPodRootFromWebId(solidSession.info.webId), options = { credentials: 'omit', cache: 'no-store', redirect: 'error' };
            // Owner reads can see a new document before its public policy has
            // committed. Both metadata resources must be available to peers.
            const [signer, key] = await Promise.all(['signer.json', 'x25519-pub.json'].map(async name => {
                try { const response = await fetch(root + 'proxion/identity/' + name, options); return response.ok ? response.json() : null; } catch { return null; }
            }));
            return signer?.direct_file_v === 1 && key?.version === 1 && key.pub === myX25519PubB64u();
        });
    }
    const [a, b] = pages, [alice, bob] = accounts;
    await showSidebar(a);
    await a.click('#add-peer-btn'); await a.waitForSelector('#add-peer-input', { visible: true }); await a.type('#add-peer-input', bob.webId);
    await a.click('#add-peer-submit-btn'); await open(a, bob.webId);

    step = 'file picker, incoming offer, keyboard acceptance and two MiB';
    const bytes = Buffer.alloc(2 * 1024 * 1024, 'x'), offer = await choose(a, 'direct-ui.txt', bytes);
    assert.equal(offer.file.digest, createHash('sha256').update(bytes).digest('hex'));
    await receivedOffer(b, alice.webId, offer.transferId);
    await accessible(b);
    assert.equal(await b.$(`[id="msg-${offer.transferId}"]`), null, 'An offer alone is not a saved attachment');
    step = 'explicit source availability, missing-source reload, reselection and real expiry';
    await clickAction(a, offer.transferId, 'availability');
    await pump(async () => (await items(b, alice.webId)).find(item => item.offer.transferId === offer.transferId)?.sourceStatus === 'available');
    await a.evaluate(async value => {
        const { directFileScope } = await import('./direct-file-protocol.js');
        await (await import('./direct-file-store.js')).createDirectFileStore().removeSource(directFileScope(value.from, value.to), value.transferId);
    }, offer);
    await Promise.all(pages.map(page => page.reload({ waitUntil: 'networkidle2' })));
    for (const page of pages) await ready(page); await open(a, bob.webId); await open(b, alice.webId);
    await a.waitForFunction(id => window.proxionDirectFiles.list(document.querySelector('#dm-list li.active').id.slice(4))
        .some(item => item.offer.transferId === id && item.canReportAvailability && !item.sourceAvailable), {}, offer.transferId);
    assert.equal(await a.$eval(row(offer.transferId) + ' [data-direct-action="retry"]', el => el.hidden), true, 'A submitted offer stays submitted when its cache copy is lost');
    assert.equal((await items(b, alice.webId)).find(item => item.offer.transferId === offer.transferId)?.sourceStatus, 'available');
    await clickAction(a, offer.transferId, 'availability');
    await pump(async () => (await items(b, alice.webId)).find(item => item.offer.transferId === offer.transferId)?.sourceStatus === 'unavailable');
    await reselect(a, offer.transferId, bytes, 'located-ui-source.txt');
    await a.waitForFunction(id => window.proxionDirectFiles.list(document.querySelector('#dm-list li.active').id.slice(4))
        .some(item => item.offer.transferId === id && item.sourceAvailable && !item.busy), {}, offer.transferId);
    await clickAction(a, offer.transferId, 'availability');
    await pump(async () => (await items(b, alice.webId)).find(item => item.offer.transferId === offer.transferId)?.sourceStatus === 'available');
    await b.focus(row(offer.transferId) + ' [data-direct-action="accept"]');
    await b.waitForFunction(id => window.proxionDirectFiles.list(document.querySelector('#dm-list li.active').id.slice(4))
        .find(item => item.offer.transferId === id)?.sourceStatus === 'unknown', { timeout: 75000, polling: 500 }, offer.transferId);
    await b.waitForFunction(id => document.querySelector(`[data-direct-transfer="${id}"] .direct-file-status`)?.textContent.includes('report has expired'), {}, offer.transferId);
    assert.equal(await b.evaluate(() => document.activeElement?.dataset.directAction), 'accept');
    const beforeAccept = (await items(b, alice.webId)).find(item => item.offer.transferId === offer.transferId);
    assert.equal(beforeAccept.sessionId, null); assert.equal(beforeAccept.received, false); assert.equal(beforeAccept.bytes, 0);
    assert.equal(writes.filter(w => w.method === 'POST' && w.url.includes('/dm-inbox/')).map(w => JSON.parse(w.body)).filter(w => w.message_id === offer.eventId).length, 1);
    console.log('✓ Explicit source reports survive reload, missing bytes report unavailable, exact reselection repairs the source and real lease expiry becomes unknown without losing Accept focus or starting a download');
    step = 'file picker, incoming offer, keyboard acceptance and two MiB';
    await privacy(b); await historyPreference(b, false); await closePrivacy(b);
    await clickAction(b, offer.transferId, 'accept'); await b.waitForSelector('#settings-modal', { visible: true });
    assert.equal(await b.$eval('#settings-dm-history-toggle', el => el.checked), false);
    await historyPreference(b, true); await closePrivacy(b);
    await clickAction(b, offer.transferId, 'accept'); await delivered(a, b, bob.webId, alice.webId, offer.transferId);
    await exactHistory(a, offer); await exactHistory(b, offer);
    await accessible(a); await accessible(b);
    assert.deepEqual(await Promise.all(pages.map(page => page.evaluate(() => window.captureAudit.calls))), [0, 0]);
    console.log('✓ Actual file picker and keyboard offer acceptance transfer 2 MiB, save exact bytes on both devices and request no media capture');

    step = 'completed history and status after reload';
    await Promise.all(pages.map(page => page.reload({ waitUntil: 'networkidle2' })));
    for (const page of pages) await ready(page);
    await open(a, bob.webId); await open(b, alice.webId);
    await delivered(a, b, bob.webId, alice.webId, offer.transferId); await exactHistory(a, offer); await exactHistory(b, offer);
    await b.waitForSelector(`[id="msg-${offer.transferId}"] a[download]`);
    console.log('✓ Both accounts recover the completed cards and readable attachment history after reload');

    step = 'release transfer copies while keeping verified chat history';
    await release(a, offer.transferId, false); await usage(a, bob.webId, 1);
    await release(a, offer.transferId); await release(b, offer.transferId); await usage(a, bob.webId, 0); await usage(b, alice.webId, 0);
    await exactHistory(a, offer); await exactHistory(b, offer);
    await Promise.all(pages.map(page => page.reload({ waitUntil: 'networkidle2' }))); for (const page of pages) await ready(page);
    await open(a, bob.webId); await open(b, alice.webId); await delivered(a, b, bob.webId, alice.webId, offer.transferId);
    assert.equal((await items(b, alice.webId))[0].retainedSource, false);
    console.log('✓ Confirmed transfer-cache removal preserves exact history, completed cards and downloadable/forwardable bytes after reload');

    step = 'partial received bytes survive reload without a delivery claim';
    const partial = await choose(a, 'partial.txt', bytes); await receivedOffer(b, alice.webId, partial.transferId);
    await a.evaluate(id => {
        const send = RTCDataChannel.prototype.send; let chunks = 0;
        window.restoreDirectSend = () => { RTCDataChannel.prototype.send = send; };
        RTCDataChannel.prototype.send = function (data) {
            if (this.label.includes(id) && window.frameKind(data) !== 'handshake') {
                if (typeof data === 'string' || ++chunks > 4) return;
            }
            return send.call(this, data);
        };
    }, partial.transferId);
    await clickAction(b, partial.transferId, 'accept');
    await pump(async () => (await items(b, alice.webId)).find(item => item.offer.transferId === partial.transferId)?.checkpointBytes === 4 * 16372);
    const partialBefore = (await items(b, alice.webId)).find(item => item.offer.transferId === partial.transferId);
    assert.equal(partialBefore.received, false); assert.equal(partialBefore.checkpointComplete, false);
    await b.reload({ waitUntil: 'networkidle2' }); await ready(b); await open(b, alice.webId);
    await b.waitForFunction(id => window.proxionDirectFiles.list(document.querySelector('#dm-list li.active').id.slice(4))
        .some(item => item.offer.transferId === id && item.checkpointPresent), {}, partial.transferId);
    const partialAfter = (await items(b, alice.webId)).find(item => item.offer.transferId === partial.transferId);
    assert.equal(partialAfter.checkpointBytes, partialBefore.checkpointBytes); assert.equal(partialAfter.sessionId, partialBefore.sessionId);
    assert.equal(partialAfter.received, false); assert.equal(partialAfter.historySaved, false);
    assert.equal(await b.evaluate(async id => !!await (await import('./dmhistory.js')).dmHistoryGet(id), partial.transferId), false);
    await b.waitForSelector(row(partial.transferId) + ' [data-direct-action="checkpoint"]');
    assert.equal(await b.$eval(row(partial.transferId) + ' [data-direct-action="checkpoint"]', el => el.hidden), true);
    await b.evaluate(async value => {
        const { directFileScope } = await import('./direct-file-protocol.js');
        // Through the storage layer: rows are encrypted and their keys tagged on disk.
        const { directFileTransaction } = await import('./direct-file-db.js');
        await directFileTransaction(indexedDB, 'checkpoints', 'readwrite', store => {
            const request = store.get(JSON.stringify([directFileScope(value.to, value.from), value.transferId]));
            request.onsuccess = () => store.put({ ...request.result, bytes: -1 });
        });
    }, partial);
    await b.reload({ waitUntil: 'networkidle2' }); await ready(b); await open(b, alice.webId);
    await b.waitForFunction(id => window.proxionDirectFiles.list(document.querySelector('#dm-list li.active').id.slice(4))
        .some(item => item.offer.transferId === id && item.checkpointDamaged), {}, partial.transferId);
    await b.waitForFunction(id => document.querySelector(`[data-direct-transfer="${id}"] .direct-file-status`)?.textContent.includes('could not be verified'), {}, partial.transferId);
    await exactHistory(b, offer);
    await accessible(b);
    await clickAction(b, partial.transferId, 'discard-checkpoint'); await b.waitForSelector('#confirm-modal', { visible: true }); await b.click('#confirm-cancel');
    assert.equal((await items(b, alice.webId)).find(item => item.offer.transferId === partial.transferId).checkpointPresent, true);
    await clickAction(b, partial.transferId, 'discard-checkpoint'); await b.waitForSelector('#confirm-modal', { visible: true }); await b.click('#confirm-ok');
    await b.waitForFunction(id => !window.proxionDirectFiles.list(document.querySelector('#dm-list li.active').id.slice(4)).find(item => item.offer.transferId === id)?.checkpointPresent, {}, partial.transferId);
    assert.equal(await b.evaluate(async value => {
        const { createDirectFileStore } = await import('./direct-file-store.js'), store = createDirectFileStore();
        return (await store.outgoingTo(value.to, value.from.webId)).filter(row => row.transferId === value.transferId && row.kind === 'accept').length;
    }, partial), 1);
    await a.evaluate(() => window.restoreDirectSend()); await clickAction(a, partial.transferId, 'cancel');
    await pump(async () => (await items(b, alice.webId)).find(item => item.offer.transferId === partial.transferId)?.phase === 'cancelled');
    await release(a, partial.transferId); await usage(a, bob.webId, 0); await usage(b, alice.webId, 0);
    console.log('✓ An interrupted channel retains its exact prefix and accepted session across reload; damaged progress stays reviewable and confirmed discard preserves the acceptance journal and other saved files');

    step = 'resume missing bytes after both endpoints reload twice';
    const resumed = await choose(a, 'resume.txt', bytes); await receivedOffer(b, alice.webId, resumed.transferId);
    async function traceChunks(limit, protocol) {
        await a.evaluate(({ id, limit, protocol }) => {
            const send = RTCDataChannel.prototype.send; window.resumeTrace = { indices: [], bytes: 0 };
            let sealedSent = 0;
            window.sealedTap = plain => {
                const chunk = window.plainChunk(plain);
                if (chunk && window.resumeTrace.indices.length < limit) { window.resumeTrace.indices.push(chunk.index); window.resumeTrace.bytes += chunk.bytes; }
            };
            RTCDataChannel.prototype.send = function (data) {
                const kind = window.frameKind(data);
                if (this.label.includes(id) && (this.protocol === protocol || this.protocol === protocol + '+pq1') && kind !== 'handshake') {
                    if (kind === 'sealed') { if (sealedSent >= limit) return; sealedSent++; }
                    else if (data instanceof ArrayBuffer) {
                        if (window.resumeTrace.indices.length >= limit) return;
                        window.resumeTrace.indices.push(new DataView(data).getUint32(4)); window.resumeTrace.bytes += data.byteLength - 12;
                    } else if (window.resumeTrace.indices.length >= limit) return;
                }
                return send.call(this, data);
            };
        }, { id: resumed.transferId, limit, protocol });
    }
    async function reloadTransfer() {
        await Promise.all(pages.map(page => page.reload({ waitUntil: 'networkidle2' }))); for (const page of pages) await ready(page);
        await open(a, bob.webId); await open(b, alice.webId);
        for (const [page, peer] of [[a, bob.webId], [b, alice.webId]]) await page.waitForFunction(({ peer, id }) => window.proxionDirectFiles.list(peer)
            .some(item => item.offer.transferId === id && item.phase === 'interrupted'), {}, { peer, id: resumed.transferId });
    }
    await traceChunks(4, 'proxion-direct-file-v1'); await clickAction(b, resumed.transferId, 'accept');
    await pump(async () => (await items(b, alice.webId)).find(item => item.offer.transferId === resumed.transferId)?.checkpointBytes === 4 * 16372);
    const acceptedSession = (await items(b, alice.webId)).find(item => item.offer.transferId === resumed.transferId).sessionId;
    // A's signer lookups after this reload never finish before it goes offline,
    // so A answers the resume knowing B's post-quantum advertisement only from
    // its stored record (read after App Lock opens, not at module load).
    let blockSigner = true;
    const signerGate = request => { if (request.isInterceptResolutionHandled()) return;
        if (blockSigner && /\/proxion\/identity\/signer\.json$/.test(request.url())) request.abort(); else request.continue(); };
    await a.setRequestInterception(true); a.on('request', signerGate);
    await reloadTransfer(); await traceChunks(3, 'proxion-direct-file-v2'); await a.setOfflineMode(true);
    await clickAction(b, resumed.transferId, 'resume');
    await b.waitForFunction(id => window.proxionDirectFiles.list(document.querySelector('#dm-list li.active').id.slice(4))
        .some(item => item.offer.transferId === id && item.phase === 'waiting-reconnect' && !item.busy), {}, resumed.transferId);
    assert.equal((await b.evaluate(id => window.proxionDirectFiles.action(id, 'checkpoint'), resumed.transferId)).reason, 'unavailable');
    assert.equal((await items(b, alice.webId)).find(item => item.offer.transferId === resumed.transferId).reconnectWaiting, true);
    blockSigner = false; await a.setOfflineMode(false);
    await pump(async () => (await items(b, alice.webId)).find(item => item.offer.transferId === resumed.transferId)?.checkpointBytes === 7 * 16372);
    a.off('request', signerGate); await a.setRequestInterception(false);
    assert.deepEqual((await a.evaluate(() => window.resumeTrace)).indices, [4, 5, 6]);
    assert.equal((await items(b, alice.webId)).find(item => item.offer.transferId === resumed.transferId).received, false);
    await reloadTransfer(); await traceChunks(1000, 'proxion-direct-file-v2');
    // Nobody presses Resume this time: the sender showing as online is enough.
    await pump(async () => (await items(b, alice.webId)).find(item => item.offer.transferId === resumed.transferId)?.received, 120000);
    await delivered(a, b, bob.webId, alice.webId, resumed.transferId); await exactHistory(a, resumed); await exactHistory(b, resumed);
    const remainingTrace = await a.evaluate(() => window.resumeTrace);
    assert.equal(remainingTrace.indices[0], 7); assert.equal(remainingTrace.bytes, resumed.file.size - 7 * 16372);
    assert.equal((await items(b, alice.webId)).find(item => item.offer.transferId === resumed.transferId).sessionId, acceptedSession);
    assert.equal(await b.evaluate(async value => {
        const store = (await import('./direct-file-store.js')).createDirectFileStore(), rows = await store.outgoingTo(value.to, value.from.webId);
        const rounds = await store.reconnects.inspect({ offer: value, self: value.to });
        if (rounds.rows.length !== 2 || rounds.latest.attempt !== 2) throw Error('Reconnect generations were not retained');
        return rows.filter(row => row.transferId === value.transferId && row.kind === 'accept').length;
    }, resumed), 1);
    assert.equal(writes.filter(w => w.method === 'POST' && w.url.includes('/dm-inbox/') && JSON.parse(w.body).message_id === resumed.eventId).length, 1);
    assert.equal(await b.$$eval(`[id="msg-${resumed.transferId}"]`, nodes => nodes.length), 1);
    await accessible(b); await release(a, resumed.transferId); await release(b, resumed.transferId); await usage(a, bob.webId, 0); await usage(b, alice.webId, 0);
    console.log('✓ Two endpoint reloads resume one accepted file from chunks 4 and 7 (the second without a click) under fresh connections; only missing bytes travel, with one offer, acceptance, saved message and original-session receipt');

    step = 'forward verified bytes with a fresh identity';
    await forward(b, offer.transferId, alice.webId);
    await pump(async () => (await items(a, bob.webId)).some(item => item.role === 'recipient'));
    const copy = (await items(a, bob.webId)).find(item => item.role === 'recipient').offer;
    assert.notEqual(copy.transferId, offer.transferId); assert.notEqual(copy.eventId, offer.eventId); assert.equal(copy.file.digest, offer.file.digest);
    assert.equal(copy.from.webId, bob.webId); assert.equal(copy.to.webId, alice.webId);
    await clickAction(a, copy.transferId, 'accept'); await delivered(b, a, alice.webId, bob.webId, copy.transferId); await exactHistory(a, copy);
    console.log('✓ Message-menu Forward retains verified local bytes and creates a fresh recipient-bound transfer');

    step = 'decline and cancellation';
    const declined = await choose(a, 'declined.txt', 'decline this'); await receivedOffer(b, alice.webId, declined.transferId);
    await clickAction(b, declined.transferId, 'decline');
    await pump(async () => (await items(a, bob.webId)).find(item => item.offer.transferId === declined.transferId)?.phase === 'declined');
    await release(a, declined.transferId);
    await reselect(a, declined.transferId, Buffer.alloc(declined.file.size, 'z'), 'wrong-source.txt');
    await a.waitForFunction(() => [...document.querySelectorAll('.toast__msg')].some(el => el.textContent.includes('different file')));
    assert.equal((await items(a, bob.webId)).find(item => item.offer.transferId === declined.transferId).sourceAvailable, false);
    await reselect(a, declined.transferId, 'decline this', 'renamed-source.bin');
    await a.waitForFunction(id => window.proxionDirectFiles.list(document.querySelector('#dm-list li.active').id.slice(4)).find(item => item.offer.transferId === id)?.sourceAvailable, {}, declined.transferId);
    assert.deepEqual((await items(a, bob.webId)).find(item => item.offer.transferId === declined.transferId).offer, declined);
    console.log('✓ Source reselection rejects same-size substitutions and accepts renamed exact bytes without changing the offer or claiming delivery');
    const cancelled = await choose(a, 'cancelled.txt', 'cancel this'); await receivedOffer(b, alice.webId, cancelled.transferId);
    await clickAction(a, cancelled.transferId, 'cancel');
    await pump(async () => (await items(b, alice.webId)).find(item => item.offer.transferId === cancelled.transferId)?.phase === 'cancelled');
    console.log('✓ Decline and cancel propagate through authenticated controls without claiming delivery');

    step = 'waiting offer survives source reload without another publication';
    const waiting = await choose(a, 'waiting.txt', 'retained across reload'); await receivedOffer(b, alice.webId, waiting.transferId);
    const count = () => writes.filter(w => w.method === 'POST' && w.url.includes('/dm-inbox/')).map(w => JSON.parse(w.body)).filter(w => w.message_id === waiting.eventId).length;
    const before = count(); assert.equal(before, 1);
    await a.evaluate(async value => {
        const { directFileScope } = await import('./direct-file-protocol.js'), { createDirectFileStore } = await import('./direct-file-store.js');
        await createDirectFileStore().removeSource(directFileScope(value.from, value.to), value.transferId);
    }, waiting);
    await a.reload({ waitUntil: 'networkidle2' }); await ready(a); await open(a, bob.webId);
    await a.waitForSelector(row(waiting.transferId)); assert.equal(count(), before);
    await reselect(a, waiting.transferId, 'retained across reload', 'recovered-source.txt');
    await a.waitForFunction(id => document.querySelector(`[data-direct-transfer="${id}"] [data-direct-action="reselect"]`)?.hidden, {}, waiting.transferId);
    await clickAction(b, waiting.transferId, 'accept'); await delivered(a, b, bob.webId, alice.webId, waiting.transferId); await exactHistory(b, waiting);
    console.log('✓ A missing unaccepted source can be reselected after reload and complete under its original identity without a second offer');

    step = 'local storage refusal, reload and finish saving';
    const refused = await choose(a, 'storage.txt', 'save only before receipt'); await receivedOffer(b, alice.webId, refused.transferId);
    await b.evaluate(() => {
        const transaction = IDBDatabase.prototype.transaction;
        window.refuseFileHistory = true;
        IDBDatabase.prototype.transaction = function (stores, mode, ...args) {
            if (window.refuseFileHistory && this.name.startsWith('proxion-dm-history') && mode === 'readwrite')
                throw new DOMException('Injected local history refusal', 'QuotaExceededError');
            return transaction.call(this, stores, mode, ...args);
        };
    });
    await clickAction(b, refused.transferId, 'accept');
    await pump(async () => (await items(b, alice.webId)).find(item => item.offer.transferId === refused.transferId)?.phase === 'waiting-storage');
    assert.equal((await items(a, bob.webId)).find(item => item.offer.transferId === refused.transferId).delivered, false);
    const refusedBefore = (await items(b, alice.webId)).find(item => item.offer.transferId === refused.transferId);
    assert.equal(refusedBefore.checkpointComplete, true); assert.equal(refusedBefore.received, false);
    await b.reload({ waitUntil: 'networkidle2' }); await ready(b); await open(b, alice.webId);
    await b.waitForSelector(row(refused.transferId) + ' [data-direct-action="checkpoint"]:not([hidden])');
    const refusedAfter = (await items(b, alice.webId)).find(item => item.offer.transferId === refused.transferId);
    assert.equal(refusedAfter.sessionId, refusedBefore.sessionId); assert.equal(refusedAfter.checkpointComplete, true); assert.equal(refusedAfter.received, false);
    await accessible(b); await clickAction(b, refused.transferId, 'checkpoint');
    await delivered(a, b, bob.webId, alice.webId, refused.transferId); await exactHistory(b, refused);
    assert.equal((await items(b, alice.webId)).find(item => item.offer.transferId === refused.transferId).checkpointPresent, false);
    console.log('✓ A full verified download survives refused history and reload; Finish saving commits readable history before acknowledging the original session');

    step = 'real voice recording and playback';
    await a.bringToFront(); await a.click('#voice-record-btn');
    await a.waitForFunction(() => document.getElementById('voice-recording-bar').classList.contains('active'));
    await sleep(1100); await a.click('#voice-record-btn');
    await pump(async () => (await items(b, alice.webId)).some(item => item.offer.file.kind === 'voice'));
    const voice = (await items(b, alice.webId)).find(item => item.offer.file.kind === 'voice').offer;
    await clickAction(b, voice.transferId, 'accept'); await delivered(a, b, bob.webId, alice.webId, voice.transferId);
    await b.waitForFunction(id => document.querySelector(`[id="msg-${id}"] audio`)?.readyState >= 1, {}, voice.transferId);
    await b.$eval(`[id="msg-${voice.transferId}"] audio`, async audio => { await audio.play(); audio.pause(); });
    await exactHistory(b, voice);
    await b.reload({ waitUntil: 'networkidle2' }); await ready(b); await open(b, alice.webId);
    await b.waitForFunction(id => document.querySelector(`[id="msg-${id}"] audio`)?.readyState >= 1, {}, voice.transferId);
    console.log('✓ Real MediaRecorder voice notes use direct offers, play from verified local bytes and remain audio after reload');

    step = 'forward a saved voice note';
    await forward(b, voice.transferId, alice.webId);
    await pump(async () => (await items(a, bob.webId)).some(item => item.role === 'recipient' && item.offer.file.kind === 'voice'));
    const voiceCopy = (await items(a, bob.webId)).find(item => item.role === 'recipient' && item.offer.file.kind === 'voice').offer;
    assert.notEqual(voiceCopy.transferId, voice.transferId); assert.deepEqual(voiceCopy.file, voice.file);
    await clickAction(a, voiceCopy.transferId, 'accept'); await delivered(b, a, alice.webId, bob.webId, voiceCopy.transferId);
    await a.waitForFunction(id => document.querySelector(`[id="msg-${id}"] audio`)?.readyState >= 1, {}, voiceCopy.transferId);
    await a.$eval(`[id="msg-${voiceCopy.transferId}"] audio`, async audio => { await audio.play(); audio.pause(); });
    console.log('✓ Forwarding a received voice note preserves its verified audio metadata under a fresh transfer');

    step = 'GIF file picker and inline image';
    const gif = await choose(a, 'direct.gif', Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'), 'image/gif');
    await receivedOffer(b, alice.webId, gif.transferId); await clickAction(b, gif.transferId, 'accept'); await delivered(a, b, bob.webId, alice.webId, gif.transferId);
    await exactHistory(b, gif); await b.waitForFunction(id => [...document.querySelectorAll(`[id="msg-${id}"] img`)].some(img => img.complete && img.naturalWidth > 0), {}, gif.transferId);
    console.log('✓ GIF selection uses the direct route and renders a locally saved image');

    step = 'send an existing local GIF from the tray';
    await a.evaluate(async () => {
        const { upsertFavorite, contentId } = await import('./gifs.js');
        const data_b64 = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
        await upsertFavorite({ id: await contentId(data_b64), filename: 'tray.gif', mime: 'image/gif', data_b64, addedAt: Date.now(), lastUsedAt: 0, useCount: 0 });
    });
    await a.bringToFront();
    if (!await a.$eval('#gif-tray-btn', el => el.getClientRects().length > 0)) await a.click('label[for="compose-more-toggle"]');
    await a.click('#gif-tray-btn'); await a.waitForSelector('#gif-tray-grid .gif-send', { visible: true }); await a.click('#gif-tray-grid .gif-send');
    if (await a.$eval('#compose-more-toggle', el => el.checked)) await a.click('label[for="compose-more-toggle"]');
    await pump(async () => (await items(b, alice.webId)).some(item => item.offer.file.name === 'tray.gif'));
    const tray = (await items(b, alice.webId)).find(item => item.offer.file.name === 'tray.gif').offer;
    await clickAction(b, tray.transferId, 'accept'); await delivered(a, b, bob.webId, alice.webId, tray.transferId); await exactHistory(b, tray);
    console.log('✓ The existing local GIF tray also publishes a direct offer and transfers exact image bytes');

    step = 'cache quota refusal and explicit slot recovery';
    assert.equal((await a.evaluate(peer => window.proxionDirectFiles.usage(peer), bob.webId)).count, 9);
    await choose(a, 'cache-fill.txt', 'last slot'); await usage(a, bob.webId, 10);
    const knownIds = (await items(a, bob.webId)).map(item => item.offer.transferId);
    await choose(a, 'cache-retry.txt', 'retry after removal', 'text/plain', false);
    await a.waitForFunction(() => [...document.querySelectorAll('.toast__msg')].some(el => el.textContent.includes('cache for this contact device is full')));
    assert.deepEqual((await items(a, bob.webId)).map(item => item.offer.transferId), knownIds); await usage(a, bob.webId, 10);
    await release(a, cancelled.transferId); await usage(a, bob.webId, 9);
    const quotaRetry = await choose(a, 'cache-retry.txt', 'retry after removal'); await receivedOffer(b, alice.webId, quotaRetry.transferId);
    await clickAction(b, quotaRetry.transferId, 'accept'); await delivered(a, b, bob.webId, alice.webId, quotaRetry.transferId); await exactHistory(b, quotaRetry);
    console.log('✓ Full cache admission leaves no orphan offer; explicit removal frees a slot and the same file can be sent successfully');

    step = 'confirmed completed-journal cleanup and reload';
    const journalBefore = await Promise.all([[a, bob.webId], [b, alice.webId]].map(([page, peer]) => page.evaluate(peer => window.proxionDirectFiles.usage(peer), peer)));
    const dropsBeforeCompact = writes.filter(w => w.method === 'POST' && w.url.includes('/dm-inbox/')).length;
    for (const [index, page] of pages.entries()) {
        await page.bringToFront(); await page.$$eval('.toast__close', buttons => buttons.forEach(button => button.click()));
        await page.evaluate(() => { document.getElementById('direct-file-maintenance').open = true; }); await page.click('#direct-file-compact'); await page.waitForSelector('#confirm-modal', { visible: true });
        await page.click('#confirm-cancel'); await page.waitForSelector('#confirm-modal', { hidden: true });
        assert.equal((await page.evaluate(peer => window.proxionDirectFiles.usage(peer), index ? alice.webId : bob.webId)).journal.archived, 0);
        const pending = (await items(page, index ? alice.webId : bob.webId)).find(item => item.phase === 'waiting-peer');
        assert.ok(pending, 'An unfinished offer must remain outside compaction');
        // This step is about trimming the log; removing the cards is checked with a large file below.
        await page.evaluate(() => { window.proxionDirectFiles.clearPast = window.proxionDirectFiles.compact; });
        await page.evaluate(() => {
            const controls = window.proxionDirectFileControls, compact = controls.compact;
            const gate = new Promise(resolve => { window.releaseJournalMaintenance = resolve; });
            controls.compact = async (...args) => { try { await gate; return await compact(...args); } finally { controls.compact = compact; } };
        });
        await page.evaluate(() => { document.getElementById('direct-file-maintenance').open = true; }); await page.click('#direct-file-compact'); await page.waitForSelector('#confirm-modal', { visible: true }); await page.click('#confirm-ok');
        await page.waitForSelector('#confirm-modal', { hidden: true });
        await page.waitForFunction(id => document.querySelector(`[data-direct-transfer="${id}"] [data-direct-action="cancel"]`)?.disabled, {}, pending.offer.transferId);
        await page.evaluate(() => window.releaseJournalMaintenance());
        await page.waitForFunction(async peer => (await window.proxionDirectFiles.usage(peer)).journal.archived > 0, {}, index ? alice.webId : bob.webId);
        const usage = await page.evaluate(peer => window.proxionDirectFiles.usage(peer), index ? alice.webId : bob.webId);
        assert.equal(usage.count, journalBefore[index].count); assert.ok(usage.journal.outgoing < journalBefore[index].journal.outgoing);
        await exactHistory(page, voice); await accessible(page);
    }
    assert.equal(writes.filter(w => w.method === 'POST' && w.url.includes('/dm-inbox/')).length, dropsBeforeCompact, 'Cleanup sends no new encrypted controls');
    for (const [index, page] of pages.entries()) {
        await page.reload({ waitUntil: 'networkidle2' }); await ready(page); await open(page, index ? alice.webId : bob.webId);
        await exactHistory(page, voice);
        await page.waitForSelector(row(voice.transferId));
        const restored = (await items(page, index ? alice.webId : bob.webId)).find(item => item.offer.transferId === voice.transferId);
        assert.equal(restored.archived, true); assert.equal(restored.historySaved, true); assert.equal(restored.sourceAvailable, true);
    }
    for (const [page, peer] of [[a, bob.webId], [b, alice.webId]]) {
        if ((await page.evaluate(peer => window.proxionDirectFiles.usage(peer), peer)).count >= 10) {
            const removable = (await items(page, peer)).find(item => item.retainedSource && item.historySaved && item.offer.transferId !== voice.transferId);
            assert.ok(removable); await release(page, removable.offer.transferId);
        }
    }
    await forward(b, voice.transferId, alice.webId);
    await pump(async () => (await items(a, bob.webId)).some(item => item.role === 'recipient' && item.offer.file.kind === 'voice' && item.offer.transferId !== voiceCopy.transferId));
    const archivedForward = (await items(a, bob.webId)).find(item => item.role === 'recipient' && item.offer.file.kind === 'voice' && item.offer.transferId !== voiceCopy.transferId).offer;
    assert.deepEqual(archivedForward.file, voice.file); await clickAction(a, archivedForward.transferId, 'accept');
    await delivered(b, a, alice.webId, bob.webId, archivedForward.transferId); await exactHistory(a, archivedForward);
    console.log('✓ Confirmed journal cleanup preserves cache slots, saved voice playback and completed cards after both endpoints reload; forwarding still sends a fresh verified copy');

    step = 'explicit recipient recovery of a cold archived original';
    const originalDelivery = (await items(a, bob.webId)).find(item => item.offer.transferId === offer.transferId);
    assert.equal(originalDelivery.archived, true);
    await a.evaluate(async id => {
        const history = await import('./dmhistory.js'), { accountDbName } = await import('./auth.js');
        await history.dmHistoryUpdateContent(id, 'Edited caption kept during recovery');
        await new Promise((resolve, reject) => {
            const request = indexedDB.open(accountDbName('proxion-dm-history'), 4);
            request.onsuccess = () => {
                const db = request.result, tx = db.transaction('native_files', 'readwrite');
                tx.objectStore('native_files').delete(id);
                tx.oncomplete = () => { db.close(); resolve(); }; tx.onerror = () => { db.close(); reject(tx.error); };
            }; request.onerror = () => reject(request.error);
        });
    }, offer.transferId);
    await a.reload({ waitUntil: 'networkidle2' }); await ready(a); await open(a, bob.webId);
    await clickAction(a, offer.transferId, 'recover');
    await pump(async () => (await items(b, alice.webId)).find(item => item.offer.transferId === offer.transferId)?.recoveryCanApprove);
    assert.equal((await items(a, bob.webId)).find(item => item.offer.transferId === offer.transferId).recoveryPhase, 'requested');
    await clickAction(b, offer.transferId, 'repair-allow'); await b.waitForSelector('#confirm-modal', { visible: true });
    await b.click('#confirm-cancel');
    assert.equal((await items(b, alice.webId)).find(item => item.offer.transferId === offer.transferId).recoveryCanApprove, true);
    const firstRecovery = (await items(b, alice.webId)).find(item => item.offer.transferId === offer.transferId).recoveryRequestId;
    await b.evaluate(id => {
        const send = RTCDataChannel.prototype.send; let count = 0;
        RTCDataChannel.prototype.send = function (data) {
            if (this.label.includes(id) && window.frameKind(data) !== 'handshake' && (typeof data === 'string' || ++count > 4)) return;
            return send.call(this, data);
        };
    }, firstRecovery);
    await clickAction(b, offer.transferId, 'repair-allow'); await b.waitForSelector('#confirm-modal', { visible: true }); await b.click('#confirm-ok');
    await pump(async () => (await items(a, bob.webId)).find(item => item.offer.transferId === offer.transferId)?.recoveryCheckpointBytes === 4 * 16372);
    assert.equal((await items(a, bob.webId)).find(item => item.offer.transferId === offer.transferId).sourceAvailable, false);
    await Promise.all(pages.map(page => page.reload({ waitUntil: 'networkidle2' })));
    for (const page of pages) await ready(page); await open(a, bob.webId); await open(b, alice.webId);
    await pump(async () => (await items(a, bob.webId)).some(item => item.offer.transferId === offer.transferId && item.recoveryCheckpointBytes === 4 * 16372)
        && (await items(b, alice.webId)).some(item => item.offer.transferId === offer.transferId));
    assert.equal((await items(a, bob.webId)).find(item => item.offer.transferId === offer.transferId).recoveryCheckpointBytes, 4 * 16372);
    assert.equal((await items(b, alice.webId)).find(item => item.offer.transferId === offer.transferId).recoveryCanApprove, false);
    await clickAction(a, offer.transferId, 'repair-stop');
    await pump(async () => !(await items(b, alice.webId)).find(item => item.offer.transferId === offer.transferId)?.recoveryRequestLive);
    await clickAction(a, offer.transferId, 'recover');
    await pump(async () => (await items(b, alice.webId)).find(item => item.offer.transferId === offer.transferId)?.recoveryCanApprove);
    const secondRecovery = (await items(b, alice.webId)).find(item => item.offer.transferId === offer.transferId).recoveryRequestId;
    assert.notEqual(secondRecovery, firstRecovery);
    await b.evaluate(id => {
        const send = RTCDataChannel.prototype.send; window.recoveryFrames = [];
        window.sealedTap = plain => { const chunk = window.plainChunk(plain); if (chunk) window.recoveryFrames.push(chunk.index); };
        RTCDataChannel.prototype.send = function (data) {
            if (this.label.includes(id) && window.frameKind(data) === 'chunk') window.recoveryFrames.push(new DataView(data).getUint32(4));
            return send.call(this, data);
        };
    }, secondRecovery);
    await a.evaluate(id => {
        const put = IDBObjectStore.prototype.put;
        window.restoreRecoveryHistory = () => { IDBObjectStore.prototype.put = put; };
        IDBObjectStore.prototype.put = function (value, ...args) {
            if (this.name === 'native_files' && value.message_id === id) throw new DOMException('Injected recovery storage refusal', 'QuotaExceededError');
            return put.call(this, value, ...args);
        };
    }, offer.transferId);
    await clickAction(b, offer.transferId, 'repair-allow'); await b.waitForSelector('#confirm-modal', { visible: true }); await b.click('#confirm-ok');
    await pump(async () => (await items(a, bob.webId)).find(item => item.offer.transferId === offer.transferId)?.recoveryPhase === 'waiting-storage');
    assert.equal((await items(a, bob.webId)).find(item => item.offer.transferId === offer.transferId).sourceAvailable, false);
    await a.evaluate(() => window.restoreRecoveryHistory()); await clickAction(a, offer.transferId, 'repair-save');
    await pump(async () => {
        const item = (await items(a, bob.webId)).find(value => value.offer.transferId === offer.transferId);
        return item?.recoveryPhase === 'restored' && !item.busy;
    });
    await exactHistory(a, offer);
    assert.equal(await a.evaluate(async id => (await (await import('./dmhistory.js')).dmHistoryGet(id)).content, offer.transferId), 'Edited caption kept during recovery');
    const repaired = (await items(a, bob.webId)).find(item => item.offer.transferId === offer.transferId);
    assert.equal(repaired.offer.from.webId, alice.webId); assert.equal(repaired.delivered, true); assert.equal(repaired.archived, true);
    assert.equal(repaired.sourceAvailable, true); assert.equal(repaired.retainedSource, false); assert.equal(repaired.sessionId, originalDelivery.sessionId);
    assert.equal((await b.evaluate(() => window.recoveryFrames))[0], 4, 'Recovery sends only the missing tail under fresh permission');
    assert.equal(await a.$$eval('[id="msg-' + offer.transferId + '"]', nodes => nodes.length), 1);
    await accessible(a); await accessible(b);
    console.log('✓ Explicit recipient permission restores an archived original after both endpoints reload, resumes only missing bytes and preserves the edited caption, original author, delivery and single message');

    step = 'a file over 2 MiB can be saved, before and after a reload';
    {
        const large = Buffer.alloc(3 * 1024 * 1024 + 4096);
        for (let i = 0; i < large.length; i++) large[i] = 32 + (i * 13 + (i >> 16)) % 90;
        const big = await choose(a, 'large.txt', large);
        await receivedOffer(b, alice.webId, big.transferId); await clickAction(b, big.transferId, 'accept');
        await pump(async () => (await items(b, alice.webId)).some(item => item.offer.transferId === big.transferId && item.received), 90000);
        // No save picker here, so the copy is streamed to disk by the service worker.
        const downloads = mkdtempSync(join(tmpdir(), 'proxion-smoke-downloads-'));
        const cdp = await b.createCDPSession();
        await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, browserContextId: b.browserContext().id });
        const saveAndHash = async () => {
            rmSync(join(downloads, 'large.txt'), { force: true });
            await b.waitForFunction(() => !!navigator.serviceWorker.controller);
            await b.evaluate(() => {
                window.showSaveFilePicker = undefined; window.blobSaves = 0;
                if (window.blobCapture) return;
                window.blobCapture = true;
                const create = URL.createObjectURL.bind(URL);
                URL.createObjectURL = blob => { window.blobSaves++; return create(blob); };
            });
            await clickAction(b, big.transferId, 'download');
            await pump(async () => existsSync(join(downloads, 'large.txt')) && readFileSync(join(downloads, 'large.txt')).length === large.length, 60000);
            assert.equal(await b.evaluate(() => window.blobSaves), 0, 'The whole file was never gathered into a Blob');
            assert.equal(b.url().includes('__proxion_download__'), false, 'The app window did not navigate');
            return createHash('sha256').update(readFileSync(join(downloads, 'large.txt'))).digest('hex');
        };
        const expected = createHash('sha256').update(large).digest('hex');
        assert.equal(await saveAndHash(), expected, 'Saved bytes match what was sent');
        await b.reload({ waitUntil: 'networkidle2' }); await ready(b); await open(b, alice.webId);
        assert.equal(await saveAndHash(), expected, 'The saved file survives a reload');
        // The clean-up leaves a finished transfer's essentials and nothing else.
        const readKinds = () => b.evaluate(async id => {
            const { directFileTransaction } = await import('./direct-file-db.js');
            const out = [];
            await directFileTransaction(indexedDB, ['controls', 'inbox', 'archives'], 'readonly', stores => {
                for (const name of ['controls', 'inbox', 'archives']) {
                    const request = stores[name].index(name === 'archives' ? 'owner' : 'scope').getAll();
                    request.onsuccess = () => { for (const row of request.result) if (row.transferId === id) out.push(...(row.records ? row.records.map(r => 'kept ' + r.kind) : ['log ' + row.kind])); };
                }
            });
            return out.sort();
        }, big.transferId);
        // A contact whose transfer is still settling is skipped and tried again, as the app does.
        let kinds = [];
        await pump(async () => {
            for (const page of pages) assert.equal((await page.evaluate(() => window.proxionForgetTransfers(604800000))).ok, true);
            kinds = await readKinds();
            return kinds.every(kind => kind.startsWith('kept '));
        }, 60000);
        assert.deepEqual(kinds, ['kept stream-accept', 'kept stream-complete', 'kept stream-offer'], 'A finished large transfer keeps no log');
        await Promise.all(pages.map(page => page.reload({ waitUntil: 'networkidle2' })));
        for (const page of pages) await ready(page); await open(a, bob.webId); await open(b, alice.webId);
        await a.waitForSelector(row(big.transferId)); await b.waitForSelector(row(big.transferId));
        assert.equal(await saveAndHash(), expected, 'The saved file is still there after the clean-up');
    }
    console.log('✓ A file over 2 MiB saves its exact bytes and is still there after a reload');

    step = 'outgoing pause preserves downloads and incoming file protocol';
    await pump(async () => (await items(b, alice.webId)).find(item => item.offer.transferId === offer.transferId)?.recoveryPhase === 'served');
    const setMode = mode => {
        const index = join(served.buildDir, 'index.html'), infoPath = join(served.buildDir, 'build-info.json');
        const html = readFileSync(index, 'utf8').replace(/(<meta name="proxion-direct-files" content=")[01](">)/, '$1' + mode + '$2');
        writeFileSync(index, html);
        const info = JSON.parse(readFileSync(infoPath, 'utf8'));
        info.features.browserDmAttachments.mode = mode === '1' ? 'direct' : 'paused';
        info.assets['index.html'] = createHash('sha256').update(html).digest('hex');
        writeFileSync(infoPath, JSON.stringify(info, null, 2) + '\n');
    };
    setMode('0'); await a.reload({ waitUntil: 'networkidle2' }); await ready(a); await open(a, bob.webId);
    await a.waitForFunction(() => window.proxionDirectFiles.newOffersPaused() && document.getElementById('direct-file-hint').textContent.includes('New file sends are paused'));
    await a.waitForFunction(async peer => await window.proxionDirectFiles.restorePeer(peer), { timeout: 30000 }, bob.webId);
    await exactHistory(a, offer);
    const pausedIds = (await items(a, bob.webId)).map(item => item.offer.transferId);
    const pausedUsage = await a.evaluate(peer => window.proxionDirectFiles.usage(peer), bob.webId);
    await choose(a, 'paused-new.txt', 'no new source or upload during pause', 'text/plain', false);
    await a.waitForFunction(() => [...document.querySelectorAll('.toast__msg')].some(el => el.textContent.includes('New file sends are paused')));
    assert.deepEqual((await items(a, bob.webId)).map(item => item.offer.transferId), pausedIds);
    assert.equal((await a.evaluate(peer => window.proxionDirectFiles.usage(peer), bob.webId)).count, pausedUsage.count);
    if ((await b.evaluate(peer => window.proxionDirectFiles.usage(peer), alice.webId)).count >= 10) {
        const removable = (await items(b, alice.webId)).find(item => item.retainedSource && item.historySaved);
        assert.ok(removable); await release(b, removable.offer.transferId);
    }
    const pauseIncoming = await choose(b, 'during-pause.txt', 'received while outgoing is paused');
    await receivedOffer(a, bob.webId, pauseIncoming.transferId); await clickAction(a, pauseIncoming.transferId, 'accept');
    await pump(async () => (await items(a, bob.webId)).find(item => item.offer.transferId === pauseIncoming.transferId)?.phase === 'waiting-storage');
    const held = (await items(a, bob.webId)).find(item => item.offer.transferId === pauseIncoming.transferId);
    assert.equal(held.checkpointComplete, true); assert.equal(held.received, false);
    assert.equal((await items(b, alice.webId)).find(item => item.offer.transferId === pauseIncoming.transferId).delivered, false);
    const localCopy = (await items(a, bob.webId)).find(item => item.retainedSource && item.historySaved && ['saved', 'delivered'].includes(item.phase));
    assert.ok(localCopy); await release(a, localCopy.offer.transferId); await clickAction(a, pauseIncoming.transferId, 'retry');
    await delivered(b, a, alice.webId, bob.webId, pauseIncoming.transferId); await exactHistory(a, pauseIncoming);
    setMode('1'); await a.reload({ waitUntil: 'networkidle2' }); await ready(a); await open(a, bob.webId);
    await a.waitForFunction(() => !window.proxionDirectFiles.newOffersPaused());
    await a.waitForFunction(async peer => await window.proxionDirectFiles.restorePeer(peer), { timeout: 30000 }, bob.webId);
    console.log('✓ Pausing outgoing creation admits no new file or source, preserves existing downloads and still receives an exact file through the advertised protocol; restoring direct mode requires no local-data reset');

    step = 'no file name or account is readable in the transfer database';
    for (const page of pages) {
        const readable = await page.evaluate(async names => {
            const db = await new Promise(resolve => { const request = indexedDB.open('proxion-direct-files-v1'); request.onsuccess = () => resolve(request.result); });
            let text = '';
            for (const table of db.objectStoreNames) {
                const rows = await new Promise(resolve => { const request = db.transaction(table).objectStore(table).getAll(); request.onsuccess = () => resolve(request.result); });
                text += JSON.stringify(rows);
            }
            db.close();
            return names.filter(name => text.includes(name));
        }, [alice.webId, bob.webId, 'direct-ui.txt', 'large.txt', 'partial.txt', 'webrtc-datachannel']);
        assert.deepEqual(readable, []);
    }
    console.log('✓ No file name, account or connection detail is readable in the transfer database');

    step = 'clearing past transfers removes a sent large file and keeps the received one';
    {
        const sent = (await items(a, bob.webId)).find(item => item.offer.file.name === 'large.txt').offer.transferId;
        await open(a, bob.webId); await a.waitForSelector(row(sent));
        await a.$eval('#direct-file-compact', button => button.click());
        await a.waitForSelector('#confirm-modal', { visible: true }); await a.click('#confirm-ok');
        await a.waitForFunction(selector => !document.querySelector(selector), {}, row(sent));
        assert.ok(await b.$(row(sent)), 'The receiver keeps the card for the file it holds');
    }
    step = 'local-history preference withdraws capability without an upload fallback';
    await privacy(b);
    await historyPreference(b, false); await closePrivacy(b);
    await b.waitForFunction(async () => {
        const { podFetchPeerSigner } = await import('./pod.js'), { solidSession } = await import('./auth.js'), { peerPodRootFromWebId } = await import('./webdm.js');
        return (await podFetchPeerSigner(peerPodRootFromWebId(solidSession.info.webId)))?.direct_file_v !== 1;
    });
    const existingIds = (await items(a, bob.webId)).map(item => item.offer.transferId);
    await a.evaluate(() => {
        window.directToasts = []; const observe = () => document.querySelectorAll('.toast__msg').forEach(el => {
            if (!window.directToasts.includes(el.textContent)) window.directToasts.push(el.textContent);
        });
        new MutationObserver(observe).observe(document.body, { childList: true, subtree: true });
        const send = window.proxionDirectFiles.send;
        window.proxionDirectFiles.send = async (...args) => { const result = await send(...args); window.lastDirectSend = result; return result; };
    });
    await choose(a, 'unsupported.txt', 'no implicit pod fallback', 'text/plain', false);
    await a.waitForFunction(() => window.directToasts.some(text => text.includes('has not enabled direct file transfers')));
    assert.deepEqual((await items(a, bob.webId)).map(item => item.offer.transferId), existingIds);
    await privacy(b);
    await historyPreference(b, true); await closePrivacy(b);
    console.log('✓ Turning off local history withdraws the advertised file capability; unsupported sends explain the restriction without uploading bytes');

    step = 'pod payload audit and hidden control history';
    assert.deepEqual(writes.filter(w => /\/proxion\/(?:dm-assets|room-assets|files)\//.test(w.url)), []);
    assert.deepEqual(writes.filter(w => w.body.includes('"data_b64"') || w.body.includes('x'.repeat(200))), [], 'Opting into text archiving must not archive direct attachment bytes');
    const drops = writes.filter(w => w.method === 'POST' && w.url.includes('/dm-inbox/'));
    assert.ok(drops.length > 20 && drops.length < 220, `${drops.length} pod control writes`);
    for (const write of drops) { const envelope = JSON.parse(write.body); assert.equal(envelope.e2e, true); assert.ok(envelope.sig); assert.ok(Buffer.byteLength(write.body) < 32768); }
    for (const page of pages) assert.equal(await page.evaluate(async () => {
        const { solidSession } = await import('./auth.js'), { podFetchPeerSigner } = await import('./pod.js'), { peerPodRootFromWebId } = await import('./webdm.js');
        const self = { webId: solidSession.info.webId, deviceId: (await podFetchPeerSigner(peerPodRootFromWebId(solidSession.info.webId))).signer };
        const incoming = await (await import('./direct-file-store.js')).createDirectFileStore().incoming(self), { dmHistoryGet } = await import('./dmhistory.js');
        return (await Promise.all(incoming.map(row => dmHistoryGet(row.id)))).some(Boolean);
    }), false);
    // Post-quantum protection actually ran: first DM envelopes carried the X-Wing
    // handshake, both sessions began with it, and file frames went through the sealed layer.
    assert.ok(drops.some(write => { const envelope = JSON.parse(write.body); return typeof (envelope.kem ?? envelope.payload?.kem) === 'string'; }), 'No DM envelope carried the post-quantum handshake');
    assert.ok(drops.some(write => { const envelope = JSON.parse(write.body); return typeof (envelope.pq_ct ?? envelope.payload?.pq_ct) === 'string'; }), 'No DM envelope carried a post-quantum ratchet step');
    assert.ok(drops.every(write => typeof JSON.parse(write.body).pq_sig === 'string'), 'A DM envelope lacked its ML-DSA signature');
    for (const [page, peer] of [[a, bob.webId], [b, alice.webId]]) {
        assert.equal(await page.evaluate(async peer => (await import('./e2e.js')).ratchetSessionQuantumSafe(peer), peer), true, 'DM session did not begin with the post-quantum handshake');
    }
    assert.ok((await a.evaluate(() => window.sealedFrames || 0)) + (await b.evaluate(() => window.sealedFrames || 0)) > 0, 'No sealed file frames since the last reload');
    assert.deepEqual(errors, []);
    console.log(`✓ ${drops.length} bounded signed/encrypted pod controls, no attachment resource writes, no control bubbles and no uncaught page errors`);
    console.log('✓ DM sessions began with the X-Wing handshake, took post-quantum ratchet steps, every envelope carried an ML-DSA signature, and file frames travelled through the sealed post-quantum layer');
    console.log('DIRECT FILE UI JOURNEY PASSED: unconfigured production-default browser DM route; no legacy media fixture');
} catch (error) {
    console.error(`✗ ${step}:`, error);
    for (const [index, page] of pages.entries()) {
        try { console.error('UI state', index, JSON.stringify(await page.evaluate(() => ({ text: document.body.innerText.slice(-4500),
            focus: document.activeElement?.outerHTML.slice(0, 300),
            width: innerWidth, toggle: document.getElementById('compose-more-toggle')?.checked, sidebar: document.getElementById('sidebar')?.className,
            toasts: window.directToasts, send: window.lastDirectSend,
            more: window.moreClickAudit,
            trace: window.resumeTrace,
            transfers: window.proxionDirectFiles?.list(document.querySelector('#dm-list li.active')?.id.slice(4)).map(item => ({
                id: item.offer.transferId, phase: item.phase, bytes: item.bytes, reason: item.reason, reconnect: item.reconnectIssue,
                checkpointBytes: item.checkpointBytes, connection: item.connection })),
            controls: ['attach-btn', 'voice-record-btn', 'message-form'].map(id => { const el = document.getElementById(id), rect = el?.getBoundingClientRect();
                return { id, inline: el?.style.cssText, display: el && getComputedStyle(el).display, rect: rect?.toJSON() }; }) })), null, 2));
            console.error('RTC trace', index, JSON.stringify(await page.evaluate(() => window.rtcTrace || [])));
            console.error('Console tail', index, JSON.stringify((page.consoleTail || []).slice(-30)));
        } catch { /* Closed page. */ }
    }
    console.error('Latest identity metadata responses:', JSON.stringify(identityReads.slice(-24)));
    console.error('Page errors:', errors); process.exitCode = 1;
} finally {
    await browser?.close(); served?.server.close(); css?.stop();
    for (const dir of [temp, served?.buildDir, served?.certDir]) if (dir) rmSync(dir, { recursive: true, force: true });
}
