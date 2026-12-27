// The MCP client with a real browser: it joins the browser's encrypted room, is
// given the room key, reads and writes; then an encrypted DM goes each way.
// The gateway never holds any of the text.
//
//   node web/smoke_agent_room_e2e.mjs
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { federatedGateway } from './scripts/federated-gateway-harness.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';
const CHROME = [process.env.PROXION_CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(existsSync);
if (!CHROME) skipSmoke('Set PROXION_CHROME for the agent room journey.');
const REPO = fileURLToPath(new URL('../', import.meta.url));
const wait = (page, fn, arg, timeout = 30000) => page.waitForFunction(fn, { timeout, polling: 250 }, arg);
const ok = text => console.log('  ✓ ' + text);
let browser, gateway, agent, stateDir, step = 'start';
const errors = [];

function startAgent(wsUrl) {
    stateDir = mkdtempSync(join(tmpdir(), 'proxion-agent-'));
    const state = join(stateDir, 'agent.json'), passphrase = 'agent smoke passphrase';
    const env = { ...process.env, PROXION_AGENT_STATE: state, PROXION_AGENT_PASSPHRASE: passphrase };
    const python = process.env.PROXION_PYTHON || 'python';
    const init = spawn(python, ['-m', 'proxion_messenger_core.mcp_server', 'init', '--state', state], { cwd: REPO, env, stdio: 'inherit' });
    return new Promise((resolve, reject) => init.on('exit', code => {
        if (code) return reject(Error('agent init failed'));
        const child = spawn(python, ['web/scripts/agent-driver.py', wsUrl], { cwd: REPO, env, stdio: ['pipe', 'pipe', 'pipe'] });
        let log = '';
        child.stderr.on('data', d => { log += d; });
        const replies = [], waiting = [];
        createInterface({ input: child.stdout }).on('line', line => (waiting.shift() || (v => replies.push(v)))(JSON.parse(line)));
        child.on('exit', () => waiting.splice(0).forEach(w => w({ error: 'agent exited: ' + log.slice(-800) })));
        const call = (name, ...args) => new Promise(done => {
            waiting.push(done);
            child.stdin.write(JSON.stringify({ call: name, args }) + '\n');
        }).then(reply => { if (reply.error) throw Error(name + ': ' + reply.error); return reply.ok; });
        resolve({ call, stop: () => child.kill(), log: () => log });
    }));
}

try {
    step = 'gateway';
    gateway = await federatedGateway('agent');
    browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox', '--disable-gpu'] });
    const owner = await browser.newPage();
    owner.on('pageerror', e => errors.push(e.message));
    await owner.evaluateOnNewDocument(() => {
        localStorage.setItem('proxion_display_name', 'Owner'); localStorage.setItem('proxion_pod_setup_skipped', '1');
    });
    await owner.goto(gateway.url, { waitUntil: 'load' });
    await wait(owner, () => document.querySelector('.dot')?.classList.contains('online'));
    agent = await startAgent(gateway.wsUrl);

    step = 'room';
    const ROOM = 'agents-' + Math.random().toString(36).slice(2, 6);
    await owner.evaluate(() => document.getElementById('create-room-btn').click());
    await owner.waitForSelector('#room-name-input', { visible: true });
    if (!await owner.evaluate(() => document.getElementById('room-e2e-toggle').checked)) throw Error('encryption is not on by default');
    await owner.type('#room-name-input', ROOM);
    await owner.evaluate(() => document.getElementById('room-create-submit').click());
    await wait(owner, () => (document.getElementById('room-invite-url')?.textContent || '').includes('?join='));
    const link = await owner.evaluate(() => document.getElementById('room-invite-url').textContent.trim());
    await owner.evaluate(() => document.getElementById('room-create-done-btn').click());
    await owner.evaluate(name => {
        const li = [...document.querySelectorAll('#room-list li')].find(l => l.textContent.includes(name));
        (li.querySelector('[data-room-id]') || li.querySelector('button,a') || li).click();
    }, ROOM);

    step = 'join';
    const joined = await agent.call('join_room', new URL(link).searchParams.get('join'));
    const roomId = joined.room_id;
    const fromAgent = 'agent-says-' + Date.now();
    await agent.call('send_room', roomId, fromAgent);
    await wait(owner, text => document.getElementById('message-feed')?.innerText.includes(text), fromAgent);
    ok('the agent joins, is given the key, and the browser reads what it sends');

    step = 'read';
    const fromOwner = 'owner-says-' + Date.now();
    await owner.focus('#message-input'); await owner.type('#message-input', fromOwner); await owner.keyboard.press('Enter');
    let history = [];
    for (let i = 0; i < 40 && !history.some(m => m.content === fromOwner); i++) {
        history = await agent.call('read_history', roomId, 50);
        await new Promise(r => setTimeout(r, 250));
    }
    const got = history.find(m => m.content === fromOwner);
    if (!got?.encrypted) throw Error('the agent did not read the sealed message: ' + JSON.stringify(history.slice(-3)));
    if (history.some(m => String(m.content).startsWith('[proxion-room-'))) throw Error('key records or ciphertext reached the reader');
    if (!(await agent.call('search', fromOwner)).some(m => m.content === fromOwner)) throw Error('search misses the encrypted room');
    ok('the agent reads and searches the browser\'s message, without key records');

    step = 'gateway-copy';
    const plain = await agent.call('_history', roomId, 100);
    if (plain.some(m => String(m.content).includes(fromOwner) || String(m.content).includes(fromAgent))) throw Error('the gateway holds plain text');
    ok('the gateway holds only ciphertext');

    step = 'dm-from-browser';
    await owner.evaluate(() => document.getElementById('members-toggle').click());
    await wait(owner, () => [...document.querySelectorAll('#members-list .member-item')].some(el => el.textContent.includes('Agent')));
    await owner.evaluate(() => [...document.querySelectorAll('#members-list .member-item')].find(el => el.textContent.includes('Agent')).click());
    await owner.waitForSelector('#profile-dm-btn', { visible: true });
    await owner.evaluate(() => document.getElementById('profile-dm-btn').click());
    await wait(owner, () => (document.getElementById('chat-header-name')?.textContent || '').startsWith('@'));
    const dm = 'for-your-eyes-' + Date.now();
    await owner.focus('#message-input'); await owner.type('#message-input', dm); await owner.keyboard.press('Enter');
    let thread = null;
    for (let i = 0; i < 40 && !thread; i++) {
        for (const t of await agent.call('list_dms')) {
            const found = (await agent.call('read_history', t.thread_id, 20)).find(m => m.content === dm);
            if (found) thread = { id: t.thread_id, from: found.from_webid, message: found };
        }
        if (!thread) await new Promise(r => setTimeout(r, 250));
    }
    if (!thread?.message.encrypted) throw Error('the agent did not read an encrypted DM: ' + agent.log().slice(-600));
    ok('the agent reads an encrypted DM from the browser');

    step = 'dm-from-agent';
    const reply = 'understood-' + Date.now();
    const sent = await agent.call('send_dm', thread.from, reply);
    if (!sent.encrypted) throw Error('the reply was not encrypted');
    await wait(owner, text => document.getElementById('message-feed')?.innerText.includes(text), reply);
    const status = await agent.call('e2e_status', thread.from);
    if (!status.post_quantum) throw Error('the session is not post-quantum: ' + JSON.stringify(status));
    if (!(await agent.call('verify_contact', thread.from, status.safety_number)).verified) throw Error('verify failed');
    const stored = await agent.call('_history', thread.id, 50);
    if (stored.some(m => m.content.includes(dm) || m.content.includes(reply))) throw Error('the gateway holds DM plain text');
    ok('the browser reads the agent\'s reply over a post-quantum session, and the gateway holds only ciphertext');

    if (errors.length) throw Error('page errors: ' + errors.join(' | '));
    console.log('AGENT ROOM E2E SMOKE PASSED');
} catch (error) {
    console.error(`  ✗ [${step}] ${error.stack}`);
    if (agent) console.error(agent.log().slice(-1500));
    if (errors.length) console.error('page errors', errors.join(' | '));
    process.exitCode = 1;
} finally {
    agent?.stop();
    if (browser) await browser.close();
    await gateway?.stop();
    if (stateDir) rmSync(stateDir, { recursive: true, force: true });
}
