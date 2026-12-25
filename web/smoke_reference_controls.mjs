// Existing UI controls with a real gateway/IndexedDB and a failed local delete.
import { existsSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { smokeGateway } from './scripts/gw-harness.mjs';
import { federatedGateway } from './scripts/federated-gateway-harness.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';
const firefox = process.env.PROXION_BROWSER === 'firefox';
const executable = (firefox ? [process.env.PROXION_FIREFOX] : [process.env.PROXION_CHROME, '/usr/bin/chromium', '/usr/bin/google-chrome'])
    .find(path => path && existsSync(path));
if (!executable) skipSmoke(firefox ? 'Set PROXION_FIREFOX to Firefox.' : 'Set PROXION_CHROME to Chromium.');
let gateway, browser, page, step = 'start';
const wire = [], emojiWire = [], errors = [];
const observed = async cmd => firefox ? page.evaluate(cmd => window.__referenceWire.filter(row => row.cmd === cmd), cmd) : cmd === 'typing' ? wire : emojiWire;
const wait = (fn, arg) => page.waitForFunction(fn, { polling: 50, timeout: 15000 }, arg);
const click = selector => page.evaluate(selector => document.querySelector(selector).click(), selector);
async function open(id) {
    await wait(id => !!document.getElementById('nav-' + id)?.querySelector('.room-item-body'), id);
    await page.evaluate(id => document.getElementById('nav-' + id).querySelector('.room-item-body').click(), id);
    await wait(id => document.getElementById('nav-' + id)?.classList.contains('active'), id);
}
async function room(name) {
    await click('#create-room-btn'); await page.type('#room-name-input', name);
    await page.evaluate(() => { document.getElementById('room-e2e-toggle').checked = false; }); // forwarding and files need a plain room
    await click('#room-create-submit');
    await wait(() => document.getElementById('room-invite-result')?.style.display !== 'none'); await click('#room-create-done-btn');
    await wait(name => [...document.querySelectorAll('#room-list li')].some(row => row.textContent.includes(name)), name);
    const id = await page.evaluate(name => [...document.querySelectorAll('#room-list li')].find(row => row.textContent.includes(name)).id.slice(4), name);
    await wait(id => document.getElementById('nav-' + id)?.classList.contains('active'), id); return id;
}
async function menu(id, action) {
    // Reopening a conversation re-renders the feed; wait for the row again.
    await wait(id => !!document.getElementById('msg-' + id), id);
    await page.evaluate(id => {
        const el = document.getElementById('msg-' + id), rect = el.getBoundingClientRect();
        el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 20, clientY: rect.top + 10 }));
    }, id);
    await page.waitForSelector('#' + action, { visible: true }); await click('#' + action);
}
try {
    gateway = firefox ? await federatedGateway('reference-firefox') : await smokeGateway();
    browser = await puppeteer.launch(firefox ? { browser: 'firefox', executablePath: executable, headless: true }
        : { executablePath: executable, headless: 'new', args: ['--no-sandbox', '--ignore-certificate-errors'] });
    page = await (await browser.createBrowserContext()).newPage(); page.on('pageerror', error => errors.push(error.message));
    if (!firefox) {
        const cdp = await page.createCDPSession(); await cdp.send('Network.enable');
        cdp.on('Network.webSocketFrameSent', event => { try { const data = JSON.parse(event.response.payloadData); if (data.cmd === 'typing') wire.push(data); if (data.cmd === 'add_room_emoji') emojiWire.push(data); } catch { /* other frames */ } });
    }
    await page.evaluateOnNewDocument(firefox => {
        // Firefox BiDi also runs preload scripts on opaque about:blank, where
        // localStorage is unavailable. Seed only the actual HTTP(S) test page.
        if (!['http:', 'https:'].includes(location.protocol)) return;
        localStorage.setItem('proxion_display_name', 'Reference Tester'); localStorage.setItem('proxion_pod_setup_skipped', '1');
        if (firefox) {
            window.__referenceWire = []; const send = WebSocket.prototype.send;
            WebSocket.prototype.send = function(raw) {
                try { const data = JSON.parse(raw); if (['typing', 'add_room_emoji'].includes(data.cmd)) window.__referenceWire.push({ cmd: data.cmd, room_id: data.room_id }); } catch { /* other frames */ }
                return send.call(this, raw);
            };
        }
    }, firefox);
    await page.goto(gateway.url, { waitUntil: 'load' }); await wait(() => document.querySelector('.dot')?.classList.contains('online'));
    const first = await room('reference-first'), second = await room('reference-second'); await open(first);
    step = 'dialog-replacement';
    await page.evaluate(async () => {
        const { showPromptModal, showConfirm } = await import('./dialogs.js');
        let cancelled = 0, actions = 0;
        showConfirm('Old confirm', () => { actions++; }, () => { cancelled++; });
        const oldAction = document.getElementById('confirm-ok').onclick;
        showConfirm('New confirm', () => { actions++; }); oldAction();
        if (cancelled !== 1 || actions || document.getElementById('confirm-modal').style.display !== 'flex') throw Error('Confirmation replacement retained stale ownership');
        const action = document.getElementById('confirm-ok').onclick; action(); action();
        if (actions !== 1) throw Error('Confirmation repeated its action');
        const first = showPromptModal('Old prompt');
        const oldSubmit = document.getElementById('prompt-form').onsubmit;
        const second = showPromptModal('New prompt');
        if (await first !== null) throw Error('Replaced prompt did not cancel');
        oldSubmit({ preventDefault() {} });
        if (document.getElementById('prompt-modal').style.display !== 'flex') throw Error('Old prompt closed new prompt');
        document.getElementById('prompt-cancel').click();
        if (await second !== null) throw Error('Prompt Cancel did not settle');
    });
    step = 'deferred-focus-does-not-steal-input';
    await page.evaluate(async () => {
        const { closeDialog } = await import('./focus-trap.js');
        const modal = document.createElement('div'); modal.setAttribute('role','dialog');
        modal.style.cssText='display:flex;position:fixed;z-index:9999';
        const first = document.createElement('input'), second = document.createElement('input');
        modal.append(first, second); document.body.append(modal);
        await Promise.resolve(); second.focus(); second.value='First';
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const kept = document.activeElement === second;
        closeDialog(modal); modal.remove();
        if (!kept) throw Error('Deferred modal focus stole the selected poll option');
    });
    step = 'detached-modal-and-motion-recovery';
    await page.evaluate(async () => {
        const { closeDialog, closeTopmostDialog } = await import('./focus-trap.js');
        const { freezeImage, playImage } = await import('./gifmotion.js');
        const tick = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const wrapper = document.createElement('section'), sibling = document.createElement('button'), modal = document.createElement('div');
        modal.setAttribute('role', 'dialog'); modal.style.cssText = 'display:flex;position:fixed;z-index:9999';
        modal.innerHTML = '<button>Modal control</button>'; wrapper.append(sibling, modal); document.body.append(wrapper);
        await tick(); if (!sibling.inert) throw Error('Fixture did not isolate the sibling');
        wrapper.remove(); await tick();
        if (sibling.inert) throw Error('Detached modal sibling retained inert state');
        closeDialog(modal); document.body.append(wrapper); await tick();
        if (sibling.inert) throw Error('Reattached content remained inaccessible'); wrapper.remove();
        let selected = 0;
        const visible = document.createElement('div'), hidden = document.createElement('div');
        for (const element of [visible, hidden]) { element.setAttribute('role', 'dialog'); element.style.cssText = 'display:flex;position:fixed;z-index:9999'; }
        hidden.style.zIndex = '10000'; hidden.style.visibility = 'hidden';
        const cancel = document.createElement('button'); cancel.dataset.modalCancel = ''; cancel.onclick = () => { selected++; closeDialog(visible); };
        visible.append(cancel); document.body.append(visible, hidden); await tick();
        if (closeTopmostDialog() !== visible || selected !== 1) throw Error('Escape selected an invisible dialog');
        closeDialog(visible); closeDialog(hidden); visible.remove(); hidden.remove();
        const image = new Image(); image.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
        await image.decode(); document.body.append(image);
        const original = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = () => { throw Error('fixture tainted canvas'); };
        try { freezeImage(image); } finally { HTMLCanvasElement.prototype.getContext = original; }
        if (getComputedStyle(image).visibility !== 'hidden') throw Error('Canvas failure left motion visible');
        playImage(image); if (image.style.visibility !== '') throw Error('Play did not restore visibility'); image.remove();
    });
    console.log('  ✓ detached inert markers, invisible dialog dismissal and reversible motion fallback');
    step = 'delivery-and-image-recovery';
    await page.evaluate(async () => {
        const { createSendStatus } = await import('./send-status.js');
        const { createNotificationNavigation, notificationAccountTag } = await import('./notification-navigation.js');
        const { downscaleImage } = await import('./media-resize.js');
        let scope = 'first', actions = 0;
        const status = createSendStatus({ getScope: () => scope });
        const bubble = id => {
            const el = document.createElement('div'); el.id = 'msg-' + id;
            el.className = 'message msg-pending'; el.innerHTML = '<span class="msg-content">Fixture delivery</span>';
            document.getElementById('message-feed').append(el); return el;
        };
        const first = bubble('fixture-confirm'); status.track('fixture-confirm', () => status.confirm('fixture-confirm'));
        status.fail('fixture-confirm'); first.querySelector('.msg-retry-btn').click();
        if (status.isUndelivered('fixture-confirm') || first.classList.contains('msg-pending')) throw Error('Synchronous confirmation was resurrected by Retry');
        const old = bubble('fixture-old'); status.track('fixture-old', () => { actions++; }); status.fail('fixture-old');
        const stale = old.querySelector('.msg-retry-btn'); scope = 'second'; stale.click();
        if (actions || status.isUndelivered('fixture-old')) throw Error('Old delivery retry crossed account scope');
        first.remove(); old.remove(); status.reset();
        const recipient_tag = await notificationAccountTag('fixture-account');
        let account = null, resolve, reject;
        const opened = new Promise((yes, no) => { resolve = yes; reject = no; });
        const timeout = setTimeout(() => reject(Error('Cancelled notification could not be retried')), 2000);
        const nav = createNotificationNavigation({ getAccount: () => account,
            findConversation: id => ({ id, type: 'dm' }), openConversation: resolve,
            review: () => reject(Error('Unexpected review')), onUnavailable: reason => reject(Error(reason)) });
        const intent = { id: 'fixture-retry', thread_id: 'fixture-thread', recipient_tag, created_at: Date.now() };
        try { nav.receive(intent); nav.cancel(); account = 'fixture-account'; nav.receive(intent); await opened; }
        finally { clearTimeout(timeout); nav.cancel(); }
        const canvas = document.createElement('canvas'); canvas.width = canvas.height = 12;
        canvas.getContext('2d').fillRect(0, 0, 12, 12);
        const encode = HTMLCanvasElement.prototype.toBlob;
        const original = new File([await new Promise(resolve => encode.call(canvas, resolve, 'image/png'))], 'fixture.jpg', { type: 'image/png' });
        HTMLCanvasElement.prototype.toBlob = function(callback) { return encode.call(this, callback, 'image/png'); };
        try {
            const resized = await downscaleImage(original);
            const header = [...new Uint8Array(await resized.arrayBuffer()).slice(0, 4)];
            if (resized.type !== 'image/png' || resized.name !== 'fixture.png' || header.join(',') !== '137,80,78,71') throw Error('Fallback encoding mislabeled its actual bytes');
        } finally { HTMLCanvasElement.prototype.toBlob = encode; }
    });
    console.log('  ✓ confirmed/stale retry controls, cancelled notification retry and real PNG fallback bytes');
    step = 'nested-dialog-focus-lifecycle';
    await page.evaluate(async () => {
        const { closeDialog } = await import('./focus-trap.js');
        const tick = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const failures = [];
        const check = (value, message) => { if (!value) failures.push(message); };
        const outside = document.createElement('button'); outside.textContent = 'Focus lifecycle opener';
        document.body.append(outside);
        const fixture = () => {
            const wrapper = document.createElement('section'), modal = document.createElement('div');
            modal.setAttribute('role', 'dialog'); modal.style.cssText = 'display:flex;position:fixed;z-index:9999';
            const button = document.createElement('button'); button.textContent = 'Dialog action'; modal.append(button);
            outside.focus(); return { wrapper, modal, button };
        };
        let f = fixture(); f.wrapper.append(f.modal); document.body.append(f.wrapper); await tick();
        check(outside.inert && document.activeElement === f.button, 'nested dialog insertion was not trapped');
        closeDialog(f.modal); f.wrapper.remove(); await tick();
        f = fixture(); document.body.append(f.wrapper); await tick(); f.wrapper.append(f.modal); await tick();
        f.wrapper.remove(); await tick();
        check(!outside.inert && document.activeElement === outside, 'removed dialog wrapper retained inert background/focus');
        closeDialog(f.modal); await tick();
        f = fixture(); document.body.append(f.wrapper); await tick(); f.wrapper.append(f.modal); await tick();
        f.wrapper.hidden = true; await tick();
        check(!outside.inert && document.activeElement === outside, 'hidden dialog ancestor retained focus ownership');
        f.wrapper.hidden = false; await tick();
        check(outside.inert && document.activeElement === f.button, 'reshown dialog ancestor was not trapped');
        closeDialog(f.modal); f.wrapper.remove(); await tick();
        f = fixture(); document.body.append(f.wrapper); await tick(); f.wrapper.append(f.modal);
        await Promise.resolve();
        const replacement = document.createElement('button'); replacement.textContent = 'Replacement control';
        f.modal.replaceChildren(replacement); await tick();
        check(document.activeElement === replacement, 'deferred focus targeted a detached control');
        closeDialog(f.modal); f.wrapper.remove(); outside.remove(); await tick();
        if (failures.length) throw Error(failures.join('; '));
    });
    console.log('  ✓ nested/removed/hidden dialog wrappers and current deferred focus');
    step = 'owner-and-block-lifecycle';
    await page.evaluate(async () => {
        const { createOwnerClaim } = await import('./ownerclaim.js');
        const { showConfirm, showPromptModal } = await import('./dialogs.js');
        const { escHtml } = await import('./util.js');
        let scope = 'first'; const sent = [];
        const owner = createOwnerClaim({ getScope: () => scope, send: payload => sent.push(payload),
            showToast: () => {}, showConfirm, showPromptModal, t: key => key, escHtml });
        owner.onRegistered({ webid: 'self', owner: true });
        owner.renderOwnerDevices({ devices: [{ did: 'self', self: true }] });
        document.querySelector('[data-owner-did="self"]').click();
        const staleConfirm = document.getElementById('confirm-ok').onclick;
        owner.renderOwnerDevices({ devices: [{ did: 'self' }, { did: 'other' }] });
        staleConfirm();
        if (sent.length) throw Error('Refreshed owner list retained self-removal authority');
        const prompt = owner.promptForCode(); scope = 'second'; owner.reset();
        document.getElementById('prompt-input').value = 'abcdefghijklmnop';
        document.getElementById('prompt-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await prompt;
        if (sent.length || owner.isOwner()) throw Error('Old owner prompt crossed account reset');
        const { createBlocks } = await import('./blocks.js');
        const blocks = createBlocks({ getScope: () => scope, getSocket: () => ({ readyState: WebSocket.OPEN,
            send: raw => sent.push(JSON.parse(raw)) }) });
        blocks.handleBlocksEvent(['old-peer']); blocks.renderBlockedList();
        const oldUnblock = document.querySelector('#settings-blocked-list button');
        scope = 'third'; blocks.renderBlockedList(); oldUnblock.click();
        if (sent.length || blocks.isBlocked('old-peer')) throw Error('Old unblock control crossed account scope');
    });
    step = 'review-and-connectivity-lifecycle';
    await page.evaluate(async () => {
        const { createGatewayChanges } = await import('./gateway-change.js');
        const { showConfirm } = await import('./dialogs.js');
        let scope = 'first', actions = [];
        const socket = { readyState: WebSocket.OPEN, send: raw => actions.push(JSON.parse(raw)) };
        const review = createGatewayChanges({ getSocket: () => socket, getScope: () => scope, showConfirm,
            getActivePeer: () => 'did:key:review-test' });
        const change = { peer_did: 'did:key:review-test', old_url: 'https://old.example', new_url: 'https://reviewed.example' };
        review.handleChangesEvent([change]); review.approve(change.peer_did);
        const stale = document.getElementById('confirm-ok').onclick;
        review.handleChangesEvent([{ ...change, new_url: 'https://replacement.example' }]); stale();
        if (actions.length) throw Error('Stale gateway confirmation sent a command');
        review.approve(change.peer_did); document.getElementById('confirm-ok').click();
        if (actions.length !== 1 || actions[0].expected_new_url !== 'https://replacement.example') throw Error('Gateway decision omitted the reviewed URL');
        review.approve(change.peer_did); scope = 'replacement-account'; review.reset();
        if (document.getElementById('confirm-modal').style.display !== 'none' || review.get(change.peer_did)) throw Error('Gateway review survived account reset');
        const { createStatusBanners } = await import('./status-banners.js');
        const originalFetch = window.fetch; let release, requests = 0;
        window.fetch = () => { requests++; return new Promise(resolve => { release = resolve; }); };
        try {
            const status = createStatusBanners({ getScope: () => scope });
            status.resetConnectivityWarnings();
            const first = status._showNatWarning(), same = status._showNatWarning();
            if (requests !== 1 || first !== same) throw Error('Connectivity requests were not coalesced');
            scope = 'third-account'; status.resetConnectivityWarnings();
            release({ ok: true, json: async () => ({ public_url_set: false }) }); await first;
            if (document.getElementById('nat-warning-banner')) throw Error('Old connectivity response crossed account reset');
        } finally { window.fetch = originalFetch; }
    });
    console.log('  ✓ gateway review binds its proposal and resets ownership; connectivity coalesces and cancels stale results');
    step = 'request-address-notification-recovery';
    await page.evaluate(async () => {
        const { createMessageRequests, requestKey } = await import('./msgrequests.js');
        let accept = false, attempts = 0, scope = 'current';
        const requests = createMessageRequests({ getScope: () => scope, onAccept: () => { attempts++; return accept; } });
        const webid = 'https://pairing-smoke.example/card#me'; requests.add({ from_webid: webid });
        const card = document.getElementById(requestKey(webid));
        requests.handleClick({ target: card.querySelector('[data-mr-action="accept"]') });
        if (!requests.has(webid) || !document.getElementById(card.id)) throw Error('Failed request action removed its retry card');
        accept = true; requests.handleClick({ target: card.querySelector('[data-mr-action="accept"]') });
        if (requests.has(webid) || attempts !== 2) throw Error('Request retry did not complete');
        const { createAddress } = await import('./address.js');
        const previous = (window.proxionAppStorage || localStorage).getItem('proxion_my_address'), descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
        let copied = null;
        const address = createAddress({ getScope: () => scope, showToast() {}, showCopyModal: value => { copied = value; } });
        try {
            (window.proxionAppStorage || localStorage).setItem('proxion_my_address', 'smoke-address');
            Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
            address.updateMyAddressBar('smoke-address'); await address.copyMyAddress();
            if (copied !== 'smoke-address') throw Error('Clipboard fallback did not preserve the address');
            address.updateMyAddressBar('');
            if (document.getElementById('my-address-bar').style.display !== 'none' || document.getElementById('my-address-short').textContent) throw Error('Cleared address remained visible');
        } finally {
            if (descriptor) Object.defineProperty(navigator, 'clipboard', descriptor); else delete navigator.clipboard;
            if (previous === null) (window.proxionAppStorage || localStorage).removeItem('proxion_my_address'); else (window.proxionAppStorage || localStorage).setItem('proxion_my_address', previous);
            address.updateMyAddressBar(previous || '');
        }
        const { createNotifications } = await import('./notifications.js');
        const notify = createNotifications({ getScope: () => scope, getSoundEnabled: () => false });
        let actions = 0;
        notify.showToast('Autonomous retry', 'error', { action: { label: 'One', onClick: () => { actions++; } } });
        notify.showToast('Autonomous retry', 'error', { action: { label: 'Two', onClick: () => { actions++; } } });
        const toasts = [...document.querySelectorAll('.toast')].filter(el => el.textContent.includes('Autonomous retry'));
        if (toasts.length !== 2) throw Error('Distinct toast actions were merged');
        const old = toasts[0].querySelector('.toast__action'); notify.reset(); old.click();
        if (actions) throw Error('A removed toast action ran');
    });
    console.log('  ✓ failed request retry, clipboard fallback, cleared address and distinct/stale toast actions');
    step = 'poll-cancel-and-navigation';
    await click('#poll-btn'); await page.waitForSelector('#poll-modal', { visible: true });
    await page.type('#poll-question', 'Cancelled poll'); await page.type('#poll-opt-1', 'One'); await page.type('#poll-opt-2', 'Two');
    await click('#poll-cancel');
    await page.evaluate(() => document.getElementById('poll-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    if (await page.$('#message-feed .message') || await page.$eval('#message-input', input => input.value)) throw Error('Cancelled poll was submitted');
    await click('#poll-btn'); await page.waitForSelector('#poll-modal', { visible: true });
    await open(second);
    if (await page.$eval('#poll-modal', modal => modal.style.display !== 'none')) throw Error('Poll survived navigation');
    await open(first);
    step = 'emoji-picker-input';
    await page.evaluate(() => {
        const input = document.getElementById('message-input'); input.value = 'before replace after'; input.setSelectionRange(7, 14);
        window.__insertEvents = []; input.addEventListener('input', () => window.__insertEvents.push(input.value));
    });
    await click('#composer-emoji-btn'); await page.waitForSelector('#composer-emoji-panel', { visible: true });
    await click('#composer-emoji-panel button');
    if (!await page.evaluate(() => document.getElementById('message-input').value === 'before 😀 after' && window.__insertEvents.includes('before 😀 after'))) throw Error('Emoji picker failed selection/input notification');
    await open(second);
    if (await page.$eval('#composer-emoji-panel', panel => panel.style.display !== 'none')) throw Error('Emoji panel survived navigation');
    await open(first); await page.evaluate(() => { document.getElementById('message-input').value = ''; });
    console.log('  ✓ dialog replacement, cancelled poll and emoji picker selection/input/navigation');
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
    if ((await observed('add_room_emoji')).length) throw Error('Cancelled emoji prompt uploaded an image');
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
    step = 'typing-switch'; const start = (await observed('typing')).length;
    await page.type('#message-input', 'first'); await open(second); await page.type('#message-input', 'second');
    const typing = (await observed('typing')).slice(start);
    if (!typing.some(row => row.room_id === first) || !typing.some(row => row.room_id === second)) throw Error('Typing throttle blocked the new conversation');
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
    step = 'ukrainian-language-selection';
    const localeContext = await browser.createBrowserContext();
    try {
        const translated = await localeContext.newPage(); translated.on('pageerror', error => errors.push(error.message));
        await translated.evaluateOnNewDocument(() => {
            if (!['http:', 'https:'].includes(location.protocol)) return;
            localStorage.setItem('proxion_display_name', 'Locale Tester'); localStorage.setItem('proxion_pod_setup_skipped', '1');
        });
        await translated.goto(gateway.url, { waitUntil: 'load' });
        await translated.waitForFunction(() => document.querySelector('.dot')?.classList.contains('online'));
        await translated.evaluate(() => document.getElementById('settings-btn').click());
        await Promise.all([translated.waitForNavigation({ waitUntil: 'load' }), translated.select('#settings-locale', 'uk')]);
        await translated.waitForFunction(() => document.documentElement.lang === 'uk' && document.getElementById('settings-locale')?.value === 'uk');
        const valid = await translated.evaluate(async () => {
            const { tn } = await import('./i18n.js');
            return document.documentElement.dir === 'ltr' && !document.querySelector('#settings-locale option[value="ru"]')
                && document.getElementById('create-room-btn').getAttribute('aria-label') === 'Створити кімнату'
                && tn('poll.votes', 2) === '2 голоси' && tn('poll.votes', 5) === '5 голосів'
                && (window.proxionAppStorage || localStorage).getItem('proxion_locale') === 'uk';
        });
        if (!valid) throw Error('Ukrainian picker, labels, plural forms or locale persistence failed');
        await translated.reload({ waitUntil: 'load' });
        await translated.waitForFunction(() => document.documentElement.lang === 'uk' && document.getElementById('settings-locale')?.value === 'uk');
        const pack = await translated.evaluate(async () => ({ ukrainian: (await fetch('./locales/uk.json')).status, retired: (await fetch('./locales/ru.json')).status }));
        if (pack.ukrainian !== 200 || pack.retired === 200) throw Error('Locale assets do not match the selectable languages');
        console.log('  ✓ actual Ukrainian picker/reload, translated labels, plurals and removed Russian asset');
    } finally { await localeContext.close(); }
    if (errors.length) throw Error(errors.join('; '));
    console.log('SMOKE PASSED: typing switch, edit, pin/unpin, failed bookmark Remove and retry, editor teardown');
} catch (error) {
    console.error(`FAIL [${step}]: ${error.stack || error}`); process.exitCode = 1;
    if (page) console.error(await page.evaluate(() => ({ feed: document.getElementById('message-feed')?.innerText, toasts: [...document.querySelectorAll('.toast')].map(el => el.textContent) })));
} finally { if (browser) await browser.close(); if (gateway) await gateway.stop(); }
