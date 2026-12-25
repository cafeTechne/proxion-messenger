// An actual background roster response must not rebuild the active room's rows
// or steal keyboard focus, even when both rooms contain the same owner.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { smokeGateway } from './scripts/gw-harness.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';

const executable = [process.env.PROXION_CHROME, '/usr/bin/chromium', '/usr/bin/google-chrome']
    .find(path => path && existsSync(path));
if (!executable) skipSmoke('Set PROXION_CHROME to a browser executable.');
let gateway, browser;
const errors = [];
try {
    gateway = await smokeGateway();
    browser = await puppeteer.launch({ executablePath: executable, headless: 'new',
        args: ['--no-sandbox', '--ignore-certificate-errors'], defaultViewport: { width: 1280, height: 900 } });
    const page = await browser.newPage(); page.on('pageerror', error => errors.push(error.message));
    await page.evaluateOnNewDocument(() => {
        localStorage.setItem('proxion_display_name', 'Members Tester');
        localStorage.setItem('proxion_pod_setup_skipped', '1');
        window.__memberReplies = {};
        const NativeSocket = window.WebSocket;
        window.WebSocket = class extends NativeSocket {
            constructor(...args) {
                super(...args); window.__memberSocket = this;
                this.addEventListener('message', event => {
                    let packet; try { packet = JSON.parse(event.data); } catch { return; }
                    if (packet.type === 'room_members') window.__memberReplies[packet.room_id] = (window.__memberReplies[packet.room_id] || 0) + 1;
                });
            }
        };
    });
    await page.goto(gateway.url, { waitUntil: 'load' });
    await page.waitForFunction(() => document.querySelector('.dot')?.classList.contains('online'));
    async function createRoom(name) {
        // Room creation changes sidebar layout and modal focus. Wait until the
        // background is interactive, then activate actual controls by keyboard
        // instead of reusing a pointer position while that layout settles.
        await page.waitForFunction(() => {
            const button = document.getElementById('create-room-btn');
            return button?.getClientRects().length && !button.closest('[inert]');
        });
        await page.focus('#create-room-btn'); await page.keyboard.press('Enter');
        await page.waitForSelector('#room-name-input', { visible: true });
        await page.type('#room-name-input', name); await page.keyboard.press('Enter');
        await page.waitForSelector('#room-create-done-btn', { visible: true });
        await page.focus('#room-create-done-btn'); await page.keyboard.press('Enter');
        await page.waitForFunction(() => getComputedStyle(document.getElementById('room-create-modal')).display === 'none'
            && !document.getElementById('create-room-btn').closest('[inert]'));
        const row = await page.waitForFunction(name => {
            const active = document.querySelector('#room-list li.active');
            return active?.textContent.includes(name) ? active.id.slice(4) : null;
        }, {}, name);
        return row.jsonValue();
    }
    const first = await createRoom('Members first'), second = await createRoom('Members second');
    assert.notEqual(first, second);
    await page.evaluate(id => document.getElementById('nav-' + id).querySelector('.room-item-body').click(), first);
    await page.waitForFunction(id => document.getElementById('nav-' + id)?.classList.contains('active'), {}, first);
    await page.evaluate(() => {
        if (getComputedStyle(document.getElementById('members-panel')).display === 'none') document.getElementById('members-toggle').click();
    });
    await page.waitForSelector('#members-list .member-item', { visible: true });
    let checked = false;
    for (let attempt = 0; attempt < 3 && !checked; attempt++) {
        const before = await page.evaluate(({ first, second }) => {
            const row = document.querySelector('#members-list .member-item');
            row.focus(); window.__activeMemberRow = row;
            const counts = { first: window.__memberReplies[first] || 0, second: window.__memberReplies[second] || 0 };
            window.__memberSocket.send(JSON.stringify({ cmd: 'get_room_members', room_id: second }));
            return counts;
        }, { first, second });
        await page.waitForFunction(({ id, count }) => (window.__memberReplies[id] || 0) > count, {}, { id: second, count: before.second });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const result = await page.evaluate(id => ({ count: window.__memberReplies[id] || 0,
            retained: window.__activeMemberRow.isConnected, focused: document.activeElement === window.__activeMemberRow }), first);
        // A legitimate simultaneous active-room refresh is a different event.
        if (result.count !== before.first) continue;
        assert.equal(result.retained, true, 'background response retains the active member row');
        assert.equal(result.focused, true, 'background response retains keyboard focus');
        checked = true;
    }
    assert.equal(checked, true, 'isolated a real background room response');
    assert.deepEqual(errors, []);
    console.log('SMOKE PASSED: background room membership preserves active rows and focus');
} finally { await browser?.close(); await gateway?.stop(); }
