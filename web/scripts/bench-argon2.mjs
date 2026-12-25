// bench-argon2.mjs: App Lock Argon2id time in a real browser, at the app's
// parameters, through argon2-wasm.js (wasm in a Worker, Worker start and module
// fetch included) and through the noble fallback on the page thread, with and
// without 4x CPU throttling. DevTools throttles only the page thread, not
// Workers, so the throttled wasm figure is the same module run on the page.
//
//   PROXION_CHROME=/path/to/chrome node scripts/bench-argon2.mjs
import { existsSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import { smokeGateway } from './gw-harness.mjs';

const CHROME = [process.env.PROXION_CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium'].find(p => p && existsSync(p));
if (!CHROME) { console.error('No Chrome found; set PROXION_CHROME.'); process.exit(2); }
const RUNS = Number(process.env.RUNS || 5);

const gw = await smokeGateway();
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, acceptInsecureCerts: true, args: ['--no-sandbox'] });
try {
    const page = await browser.newPage();
    // The page CSP refuses WebAssembly (only the Worker may compile it); lift it
    // here so the module can also be timed on the throttled page thread.
    await page.setBypassCSP(true);
    await page.goto(gw.url + 'health', { waitUntil: 'load' });
    const cdp = await page.createCDPSession();
    const median = (xs) => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    for (const rate of [1, 4]) {
        await cdp.send('Emulation.setCPUThrottlingRate', { rate });
        const r = await page.evaluate(async (runs) => {
            const { argon2id } = await import('/argon2-wasm.js');
            const { argon2idAsync } = await import('/pq.bundle.js');
            const { PASSPHRASE_KDF } = await import('/applock-vault.js');
            const { argon2idWasm } = await import('/argon2-worker.js');
            const module = await (await fetch('/argon2.wasm')).arrayBuffer();
            const opts = { ...PASSPHRASE_KDF, dkLen: 32 };
            const pass = new TextEncoder().encode('bench passphrase'), salt = new Uint8Array(16).fill(7);
            const time = async (fn) => { const t = performance.now(); const out = await fn(); return [performance.now() - t, out]; };
            const hex = (b) => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
            const wasm = [], inline = [], noble = [];
            let a, b;
            for (let i = 0; i < runs; i++) {
                let ms;
                [ms, a] = await time(() => argon2id(pass, salt, opts, { fallback: () => { throw Error('wasm path failed') } }));
                wasm.push(ms);
                [ms] = await time(() => argon2idWasm(module, { pass: pass.slice(), salt, ...opts }));
                inline.push(ms);
                [ms, b] = await time(() => argon2idAsync(pass, salt, opts));
                noble.push(ms);
            }
            return { wasm, inline, noble, same: hex(a) === hex(b) };
        }, RUNS);
        const fmt = (xs) => `${median(xs).toFixed(0)} ms [${xs.map(x => x.toFixed(0))}]`;
        console.log(`cpu x${rate}: wasm in Worker ${fmt(r.wasm)}; wasm on page thread ${fmt(r.inline)}; noble ${fmt(r.noble)}; same bytes: ${r.same}`);
        if (!r.same) process.exitCode = 1;
    }
} finally {
    await browser.close();
    await gw.stop();
}
