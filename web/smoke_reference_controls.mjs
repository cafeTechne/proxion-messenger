// Existing UI controls with a real gateway/IndexedDB and a failed local delete.
import { existsSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import { smokeGateway } from './scripts/gw-harness.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';
const chrome = [process.env.PROXION_CHROME, '/usr/bin/chromium', '/usr/bin/google-chrome'].find(path => path && existsSync(path));
if (!chrome) skipSmoke('Set PROXION_CHROME to Chromium.');
let gateway, browser, page, step = 'start';
const wire = [], emojiWire = [], errors = [];
const wait = (fn, arg) => page.waitForFunction(fn, { polling: 50, timeout: 15000 }, arg);
const click = selector => page.evaluate(selector => document.querySelector(selector).click(), selector);
async function open(id) {
    await wait(id => !!document.getElementById('nav-' + id)?.querySelector('.room-item-body'), id);
    await page.evaluate(id => document.getElementById('nav-' + id).querySelector('.room-item-body').click(), id);
    await wait(id => document.getElementById('nav-' + id)?.classList.contains('active'), id);
}
async function room(name) {
    await click('#create-room-btn'); await page.type('#room-name-input', name); await click('#room-create-submit');
    await wait(() => document.getElementById('room-invite-result')?.style.display !== 'none'); await click('#room-create-done-btn');
    await wait(name => [...document.querySelectorAll('#room-list li')].some(row => row.textContent.includes(name)), name);
    const id = await page.evaluate(name => [...document.querySelectorAll('#room-list li')].find(row => row.textContent.includes(name)).id.slice(4), name);
    await wait(id => document.getElementById('nav-' + id)?.classList.contains('active'), id); return id;
}
async function menu(id, action) {
    await page.evaluate(id => {
        const el = document.getElementById('msg-' + id), rect = el.getBoundingClientRect();
        el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 20, clientY: rect.top + 10 }));
    }, id);
    await page.waitForSelector('#' + action, { visible: true }); await click('#' + action);
}
try {
    gateway = await smokeGateway(); browser = await puppeteer.launch({ executablePath: chrome, headless: 'new', args: ['--no-sandbox', '--ignore-certificate-errors'] });
    page = await (await browser.createBrowserContext()).newPage(); page.on('pageerror', error => errors.push(error.message));
    const cdp = await page.createCDPSession(); await cdp.send('Network.enable');
    cdp.on('Network.webSocketFrameSent', event => { try { const data = JSON.parse(event.response.payloadData); if (data.cmd === 'typing') wire.push(data); if (data.cmd === 'add_room_emoji') emojiWire.push(data); } catch { /* other frames */ } });
    await page.evaluateOnNewDocument(() => { localStorage.setItem('proxion_display_name', 'Reference Tester'); localStorage.setItem('proxion_pod_setup_skipped', '1'); });
    await page.goto(gateway.url, { waitUntil: 'load' }); await wait(() => document.querySelector('.dot')?.classList.contains('online'));
    const first = await room('reference-first'), second = await room('reference-second'); await open(first);
    step = 'emoji-cancel';
    async function manage(id) {
        await page.evaluate(id => {
            const el = document.getElementById('nav-' + id), rect = el.getBoundingClientRect();
            el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 5, clientY: rect.top + 5 }));
        }, id);
        await page.waitForSelector('#sctx-emoji', { visible: true }); await click('#sctx-emoji');
        await page.waitForSelector('#room-emoji-modal', { visible: true });
    }
    async function imageInput(id) {
        await page.evaluate(id => {
            const cv = document.createElement('canvas'); cv.width = cv.height = 10;
            cv.getContext('2d').fillRect(0, 0, 10, 10);
            const bytes = Uint8Array.from(atob(cv.toDataURL('image/png').split(',')[1]), char => char.charCodeAt(0));
            const transfer = new DataTransfer(); transfer.items.add(new File([bytes], 'custom.png', { type: 'image/png' }));
            const input = document.getElementById(id); input.files = transfer.files; input.dispatchEvent(new Event('change', { bubbles: true }));
        }, id);
    }
    await manage(first); await imageInput('room-emoji-upload-input'); await page.waitForSelector('#prompt-modal', { visible: true });
    await click('#prompt-cancel'); await page.waitForSelector('#prompt-modal', { hidden: true });
    if (emojiWire.length) throw Error('Cancelled emoji prompt uploaded an image');
    step = 'emoji-upload-delete'; await imageInput('room-emoji-upload-input'); await page.waitForSelector('#prompt-modal', { visible: true });
    await page.type('#prompt-input', 'custom_one'); await click('#prompt-ok');
    await wait(() => document.getElementById('room-emoji-list')?.textContent.includes(':custom_one:'));
    await click('#room-emoji-list button'); await wait(() => !document.querySelector('#room-emoji-list code'));
    await click('#room-emoji-close');
    step = 'meme-cancel-encoding'; await imageInput('meme-file-input'); await page.waitForSelector('#meme-modal', { visible: true });
    await page.evaluate(() => {
        const cv = document.getElementById('meme-canvas'), original = cv.toBlob;
        cv.toBlob = function(callback, ...args) {
            original.call(this, blob => { window.__releaseMeme = () => { cv.toBlob = original; callback(blob); }; }, ...args);
        };
    });
    await click('#meme-send'); await wait(() => !!window.__releaseMeme); await click('#meme-cancel'); await open(second);
    await page.evaluate(() => window.__releaseMeme());
    if (await page.$('#message-feed .attachment')) throw Error('Cancelled meme moved to another room');
    await open(first);
    step = 'normal-meme'; await imageInput('meme-file-input'); await page.waitForSelector('#meme-modal', { visible: true }); await click('#meme-send');
    await wait(() => !!document.querySelector('#message-feed .attachment a[download="meme.webp"]'));
    const imageId = await page.evaluate(() => document.querySelector('#message-feed .attachment a[download="meme.webp"]').closest('.message').dataset.messageId);
    step = 'gif-library'; await menu(imageId, 'ctx-save-gif'); await click('#gif-tray-btn');
    await wait(() => !!document.querySelector('#gif-tray-grid .gif-send'));
    await click('#gif-tray-grid .gif-send');
    await wait(() => document.querySelectorAll('#message-feed .attachment a[download="meme.webp"]').length === 2);
    await click('#gif-tray-btn'); await wait(() => !!document.querySelector('#gif-tray-grid .gif-remove'));
    await click('#gif-tray-grid .gif-remove'); await wait(() => !document.querySelector('#gif-tray-grid .gif-send')); await click('#gif-tray-btn');
    console.log('  ✓ emoji Cancel/upload/delete and cancelled/normal meme encoding use their original context');
    step = 'typing-switch'; const start = wire.length;
    await page.type('#message-input', 'first'); await open(second); await page.type('#message-input', 'second');
    if (!wire.slice(start).some(row => row.room_id === first) || !wire.slice(start).some(row => row.room_id === second)) throw Error('Typing throttle blocked the new conversation');
    await open(first); await page.evaluate(() => { document.getElementById('message-input').value = ''; });
    step = 'send-and-edit'; await page.type('#message-input', 'reference-original'); await page.keyboard.press('Enter');
    await wait(() => [...document.querySelectorAll('#message-feed .message')].some(el => el.textContent.includes('reference-original') && !el.classList.contains('msg-pending')));
    const id = await page.evaluate(() => [...document.querySelectorAll('#message-feed .message')].find(el => el.textContent.includes('reference-original')).dataset.messageId);
    step = 'reaction-picker-navigation'; await menu(id, 'ctx-react');
    await wait(() => document.getElementById('emoji-picker')?.style.display === 'grid'); await open(second);
    if (await page.evaluate(() => document.getElementById('emoji-picker')?.style.display !== 'none')) throw Error('Reaction picker survived conversation replacement');
    await open(first);
    step = 'edit'; await menu(id, 'ctx-edit'); await page.waitForSelector('.edit-input');
    await page.evaluate(() => { document.querySelector('.edit-input').value = 'reference-edited'; }); await click('.edit-confirm-btn');
    await wait(id => document.getElementById('msg-' + id)?.textContent.includes('reference-edited') && !document.querySelector('.edit-input'), id);
    step = 'pin'; await menu(id, 'ctx-pin'); await click('#pin-panel-btn');
    await wait(id => !!document.querySelector(`[data-pin-action="unpin"][data-msg-id="${id}"]`), id);
    await click('[data-pin-action="unpin"]'); await wait(() => !document.querySelector('#pin-list [data-pin-action="unpin"]')); await click('#pin-panel-close');
    step = 'bookmark'; await menu(id, 'ctx-bookmark'); await click('#saved-panel-btn');
    await wait(id => !!document.querySelector(`[data-saved-action="remove"][data-message-id="${id}"]`), id);
    await page.evaluate(id => {
        const original = IDBObjectStore.prototype.delete;
        IDBObjectStore.prototype.delete = function(key) {
            if (this.name === 'saved' && key === id) { IDBObjectStore.prototype.delete = original; window.__deleteRejected = true; throw Error('injected local storage failure'); }
            return original.call(this, key);
        };
    }, id);
    await click('[data-saved-action="remove"]');
    await wait(() => window.__deleteRejected && [...document.querySelectorAll('.toast')].some(el => /update failed/i.test(el.textContent)));
    if (!await page.$('[data-saved-action="remove"]')) throw Error('Failed Remove lost the saved reference');
    await click('[data-saved-action="remove"]'); await wait(() => !document.querySelector('#saved-list [data-saved-action="remove"]'));
    step = 'edit-navigation'; await click('#saved-panel-close'); await menu(id, 'ctx-edit'); await open(second);
    if (await page.$('.edit-input')) throw Error('Editor survived conversation replacement');
    await open(first); await wait(id => document.getElementById('msg-' + id)?.textContent.includes('reference-edited'), id);
    if (errors.length) throw Error(errors.join('; '));
    console.log('SMOKE PASSED: typing switch, edit, pin/unpin, failed bookmark Remove and retry, editor teardown');
} catch (error) {
    console.error(`FAIL [${step}]: ${error.stack || error}`); process.exitCode = 1;
    if (page) console.error(await page.evaluate(() => ({ feed: document.getElementById('message-feed')?.innerText, toasts: [...document.querySelectorAll('.toast')].map(el => el.textContent) })));
} finally { if (browser) await browser.close(); if (gateway) await gateway.stop(); }
