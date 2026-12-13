import { existsSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import { federatedGateway } from './scripts/federated-gateway-harness.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';
const CHROME = [process.env.PROXION_CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(existsSync);
if (!CHROME) skipSmoke('Set PROXION_CHROME for the real native Forward journey.');
const wait = (page, fn, arg, timeout = 30000) => page.waitForFunction(fn, { timeout, polling: 200 }, arg);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let browser, step = 'start'; const gateways = [], errors = [];
async function online(page) { await wait(page, () => document.querySelector('.dot')?.classList.contains('online')); }
async function client(gateway, label, holdCommit = false) {
    const page = await (await browser.createBrowserContext()).newPage(); page._console = [];
    page.on('pageerror', error => errors.push(label + ': ' + error.message));
    page.on('console', message => page._console.push(message.text()));
    await page.evaluateOnNewDocument(({ label, holdCommit }) => {
        localStorage.setItem('proxion_display_name', label); localStorage.setItem('proxion_pod_setup_skipped', '1');
        // This smoke covers gateway custody of native files, which desktop users
        // reach only with direct files turned off (smoke_native_direct_files covers the default).
        localStorage.setItem('proxion_desktop_direct_files', '0');
        if (holdCommit) {
            const send = WebSocket.prototype.send;
            WebSocket.prototype.send = function (wire) {
                let command; try { command = JSON.parse(wire); } catch { /* other frame */ }
                if (command?.cmd === 'native_media_commit' && !window.__forwardAllowCommit) return;
                return send.call(this, wire);
            };
        }
        window.__forwardFrames = [];
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (wire) {
            let packet; try { packet = JSON.parse(wire); } catch { /* other frame */ }
            if (packet) window.__forwardFrames.push(packet);
            return send.call(this, wire);
        };
        window.__forwardDrafts = async () => {
            const did = localStorage.getItem('proxion_identity_did'), e2e = await import('./e2e.js');
            return (await import('./native-media-drafts.js')).createNativeMediaStore(indexedDB, { maxCipherBytes: 25 * 1024 * 1024 })
                .list(JSON.stringify(['outgoing', did, did, e2e.e2eScopedKey('')]));
        };
    }, { label, holdCommit });
    await page.goto(gateway.url, { waitUntil: 'load' }); await online(page); return page;
}
async function befriend(sender, receiver) {
    await receiver.bringToFront(); await receiver.click('#settings-btn');
    await wait(receiver, () => !!localStorage.getItem('proxion_my_address'));
    const address = await receiver.evaluate(() => localStorage.getItem('proxion_my_address'));
    await receiver.click('#settings-cancel-btn');
    await sender.bringToFront(); await sender.click('#add-peer-btn'); await sender.waitForSelector('#add-peer-input', { visible: true });
    await sender.type('#add-peer-input', address); await sender.click('#add-peer-submit-btn');
    await receiver.bringToFront(); await receiver.waitForSelector('[data-fr-action="accept"]', { visible: true });
    await receiver.click('[data-fr-action="accept"]');
}
async function thread(page, label) {
    await wait(page, label => [...document.querySelectorAll('#dm-list li.dm-item')].some(row => row.querySelector('.dm-item-label')?.getAttribute('title') === label), label);
    return page.evaluate(label => [...document.querySelectorAll('#dm-list li.dm-item')].find(row => row.querySelector('.dm-item-label')?.getAttribute('title') === label).id.slice(4), label);
}
async function open(page, id) {
    await page.bringToFront(); await page.locator(`[id="nav-${id}"] [data-roving-target]`).click();
    await wait(page, id => document.getElementById('nav-' + id)?.classList.contains('active'), id);
}
async function sendText(page, text) { await page.focus('#message-input'); await page.type('#message-input', text); await page.keyboard.press('Enter'); }
async function history(page, query) { return page.evaluate(async query => (await (await import('./dmhistory.js')).dmHistorySearch(query)), query); }
async function saved(page, query) { await wait(page, async query => (await (await import('./dmhistory.js')).dmHistorySearch(query)).length > 0, query); return (await history(page, query))[0]; }
async function forward(page, id, destination) {
    await page.waitForSelector(`[id="msg-${id}"]`); await page.evaluate(id => document.getElementById('msg-' + id).scrollIntoView({ block: 'center' }), id);
    await page.focus(`[id="msg-${id}"]`); await page.keyboard.down('Shift'); await page.keyboard.press('F10'); await page.keyboard.up('Shift');
    await page.waitForSelector('#ctx-forward', { visible: true });
    await wait(page, () => document.getElementById('ctx-menu')?.contains(document.activeElement));
    await page.focus('#ctx-forward'); await page.keyboard.press('Enter'); await page.waitForSelector('#forward-modal', { visible: true });
    // The modal schedules initial focus on animation frame. Wait for it before
    // selecting a destination, so it cannot steal the fixture's Enter key.
    await wait(page, () => document.getElementById('forward-modal')?.contains(document.activeElement));
    const selector = `[data-forward-thread-id="${destination}"]`;
    await page.waitForSelector(selector, { visible: true }); await page.focus(selector); await page.keyboard.press('Enter');
    await page.waitForSelector('#forward-modal', { hidden: true });
}
async function prepared(page, name) {
    await wait(page, async name => (await window.__forwardDrafts()).some(row => row.metadata.name === name && row.stage === 'sealed'), name);
    return page.evaluate(async name => {
        const row = (await window.__forwardDrafts()).find(row => row.metadata.name === name);
        const hash = async bytes => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].join(',');
        return { id: row.id, thread: row.view.id, header: row.hdr,
            keyTag: await hash(new TextEncoder().encode(row.prepared.body.key)), iv: row.prepared.body.iv,
            cipherHash: await hash(row.prepared.ct) };
    }, name);
}
async function byteHash(page, id) {
    return page.evaluate(async id => {
        const record = await (await import('./dmhistory.js')).dmHistoryGet(id);
        const bytes = Uint8Array.from(atob(record?.file?.data_b64 || ''), character => character.charCodeAt(0));
        return { size: bytes.length, hash: [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].join(','), mime: record?.file?.mime_type };
    }, id);
}
try {
    for (const name of ['a', 'b', 'c']) gateways.push(await federatedGateway(name));
    browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox', '--disable-gpu',
        '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
    const [a, b, c] = [await client(gateways[0], 'Forward A', true), await client(gateways[1], 'Forward B'), await client(gateways[2], 'Forward C', true)];
    step = 'friendships'; await befriend(a, b); await befriend(a, c);
    const ab = await thread(a, 'Forward B'), ac = await thread(a, 'Forward C'), ba = await thread(b, 'Forward A'), ca = await thread(c, 'Forward A');
    await open(b, ba); await open(a, ab); await open(c, ca);
    step = 'text-source'; const text = 'forward-text-' + Date.now(); await open(b, ba); await sendText(b, text);
    const originalText = await saved(a, text); await open(a, ab);
    await a.evaluate(() => {
        const set = Storage.prototype.setItem;
        window.__restoreForwardIntent = () => { Storage.prototype.setItem = set; };
        Storage.prototype.setItem = function (key, value) {
            if (key.startsWith('proxion_e2e_send_job_')) throw new DOMException('copy intent fault', 'QuotaExceededError');
            return set.call(this, key, value);
        };
    });
    step = 'text-failed-admission'; await forward(a, originalText.message_id, ac);
    if ((await history(c, text)).length) throw Error('failed copy intent leaked a message');
    await a.evaluate(() => window.__restoreForwardIntent());
    await open(a, ab); step = 'text-copy'; await forward(a, originalText.message_id, ac); const textCopy = await saved(c, text);
    if (textCopy.message_id === originalText.message_id || (await history(c, text)).length !== 1) throw Error('text copy reused source identity or duplicated');
    await a.reload({ waitUntil: 'load' }); await online(a); await open(a, ac); await c.reload({ waitUntil: 'load' }); await online(c); await open(c, ca);
    if ((await history(c, text)).length !== 1) throw Error('text copy did not survive reload once');
    console.log('  ✓ private text Forward uses a fresh encrypted send; failed intent admits nothing, retry/reload keeps one copy');
    step = 'native-file-source'; const name = 'native-forward-' + Date.now() + '.txt';
    await open(b, ba); await b.evaluate(name => {
        const bytes = new Uint8Array(600 * 1024); for (let n = 0; n < bytes.length; n++) bytes[n] = n % 251;
        const files = new DataTransfer(); files.items.add(new File([bytes], name, { type: 'text/plain' }));
        const input = document.getElementById('file-input'); input.files = files.files; input.dispatchEvent(new Event('change', { bubbles: true }));
    }, name);
    await b.waitForSelector('#file-confirm-modal', { visible: true }); await b.click('#file-confirm-ok');
    const originalFile = await saved(a, name), originalPrepared = await prepared(b, name), originalBytes = await byteHash(a, originalFile.message_id);
    await open(a, ab); step = 'native-file-copy'; await forward(a, originalFile.message_id, ac);
    const copyFile = await saved(c, name), copyPrepared = await prepared(a, name), copiedBytes = await byteHash(c, copyFile.message_id);
    if (JSON.stringify(originalBytes) !== JSON.stringify(copiedBytes)) throw Error('Forward changed native file bytes');
    if (originalPrepared.id === copyPrepared.id || originalPrepared.keyTag === copyPrepared.keyTag || originalPrepared.iv === copyPrepared.iv
        || originalPrepared.cipherHash === copyPrepared.cipherHash || copyPrepared.thread !== ac) throw Error('Forward reused original crypto/identity or selected wrong thread');
    step = 'copy-independent-of-source'; await open(a, ab);
    await a.waitForSelector(`[id="msg-${originalFile.message_id}"]`);
    await a.click(`[id="msg-${originalFile.message_id}"]`, { button: 'right' }); await a.waitForSelector('#ctx-delete-me', { visible: true }); await a.click('#ctx-delete-me');
    await wait(a, async id => !await (await import('./dmhistory.js')).dmHistoryGet(id), originalFile.message_id);
    if ((await prepared(b, name)).cipherHash !== originalPrepared.cipherHash) throw Error('Forward mutated original sender ciphertext');
    await gateways[0].restart(); await gateways[2].restart();
    await a.reload({ waitUntil: 'load' }); await online(a); await open(a, ac); await c.reload({ waitUntil: 'load' }); await online(c); await open(c, ca);
    const retry = await prepared(a, name);
    if (JSON.stringify(retry) !== JSON.stringify(copyPrepared)) throw Error('lost-ACK copy retry changed prepared ciphertext/header/id');
    await a.evaluate(() => { window.__forwardAllowCommit = true; }); await c.evaluate(() => { window.__forwardAllowCommit = true; });
    await wait(a, async id => !(await window.__forwardDrafts()).some(row => row.id === id), copyPrepared.id, 45000);
    if ((await history(c, name)).length !== 1 || JSON.stringify(await byteHash(c, copyFile.message_id)) !== JSON.stringify(originalBytes)) throw Error('copy recovery duplicated or corrupted the file');
    console.log('  ✓ native file Forward creates fresh key/IV/id/ciphertext, preserves bytes, survives original local deletion and exact lost-ACK gateway/browser restart recovery');
    step = 'voice-copy'; await open(b, ba);
    const mic = await b.$('#voice-record-btn'), box = await mic.boundingBox();
    await b.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await b.mouse.down(); await pause(1300); await b.mouse.up();
    const voice = await saved(a, 'voice.webm'); await open(a, ab); const voiceBytes = await byteHash(a, voice.message_id);
    await forward(a, voice.message_id, ac); const voiceCopy = await saved(c, 'voice.webm');
    if (JSON.stringify(await byteHash(c, voiceCopy.message_id)) !== JSON.stringify(voiceBytes) || voiceBytes.mime !== 'audio/webm') throw Error('voice copy lost original audio bytes/type');
    await c.bringToFront(); await open(c, ca); await c.waitForSelector(`[id="msg-${voiceCopy.message_id}"] audio`);
    await c.$eval(`[id="msg-${voiceCopy.message_id}"] audio`, element => element.play());
    await wait(c, id => document.getElementById('msg-' + id)?.querySelector('audio')?.currentTime > 0, voiceCopy.message_id);
    step = 'later-text'; await open(a, ac); const later = 'later-forward-' + Date.now(); await sendText(a, later); await saved(c, later);
    const privateFrames = await a.evaluate(() => window.__forwardFrames);
    step = 'ordinary-room-forward';
    async function createRoom(name) {
        await a.bringToFront(); await a.click('#create-room-btn');
        await a.waitForSelector('#room-name-input', { visible: true }); await a.type('#room-name-input', name);
        await a.evaluate(() => { document.getElementById('room-e2e-toggle').checked = false; }); // forwarding into encrypted rooms is off
        await a.click('#room-create-submit');
        await wait(a, name => [...document.querySelectorAll('#room-list li')].some(row => row.textContent.includes(name)), name);
        await a.evaluate(() => document.getElementById('room-create-done-btn')?.click());
        return a.evaluate(name => [...document.querySelectorAll('#room-list li')].find(row => row.textContent.includes(name)).id.slice(4), name);
    }
    const room1 = await createRoom('forward-source-room'), room2 = await createRoom('forward-copy-room');
    await open(a, room1); const roomText = 'room-forward-' + Date.now(); await sendText(a, roomText);
    await wait(a, text => [...document.querySelectorAll('#message-feed [id^="msg-"]')].some(row => row.textContent.includes(text)), roomText);
    const roomSource = await a.evaluate(text => [...document.querySelectorAll('#message-feed [id^="msg-"]')].find(row => row.textContent.includes(text)).id.slice(4), roomText);
    await forward(a, roomSource, room2);
    // Closing the picker is not admission. Require the fresh copy in the
    // destination before reload; the source row has identical text already.
    await wait(a, ({ destination, source, text }) => document.getElementById('nav-' + destination)?.classList.contains('active')
        && [...document.querySelectorAll('#message-feed [id^="msg-"]')].some(row => row.id !== 'msg-' + source
            && row.textContent.includes(text) && !row.classList.contains('msg-pending')),
    { destination: room2, source: roomSource, text: roomText });
    step = 'ordinary-room-forward-reload';
    await a.reload({ waitUntil: 'load' }); await online(a); await open(a, room2);
    await wait(a, text => [...document.querySelectorAll('#message-feed [id^="msg-"]')].filter(row => row.textContent.includes(text)).length === 1, roomText);
    const roomCopy = await a.evaluate(text => [...document.querySelectorAll('#message-feed [id^="msg-"]')].find(row => row.textContent.includes(text)).id.slice(4), roomText);
    if (roomCopy === roomSource) throw Error('room Forward reused the original message id');
    console.log('  ✓ ordinary room Forward uses a fresh destination message and survives reload once');
    const leaked = privateFrames.some(frame => frame.cmd === 'forward_message'
        || ['native_media_begin', 'native_media_part', 'send_file'].includes(frame.cmd) && JSON.stringify(frame).includes(name));
    if (leaked) throw Error('Forward exposed a plaintext gateway shortcut or native filename');
    if (errors.length) throw Error(errors.join(' | '));
    console.log('  ✓ real recorded voice remains playable after Forward; later text decrypts and no private source uses forward_message/plaintext metadata');
    console.log('SMOKE PASSED');
} catch (error) { console.error(`  ✗ [${step}] ${error.stack}`);
    for (const page of await browser?.pages() || []) console.error('browser diagnostics', await page.evaluate(() => ({ feed: document.getElementById('message-feed')?.innerText, active: document.activeElement?.outerHTML, toasts: [...document.querySelectorAll('.toast')].map(el => el.textContent), console: window.__forwardErrors, frames: window.__forwardFrames?.slice(-8) })).catch(() => null));
    process.exitCode = 1; }
finally { if (browser) await browser.close(); for (const gateway of gateways.reverse()) await gateway.stop(); }
