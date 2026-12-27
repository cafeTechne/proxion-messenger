// Inspect active room voice, which is absent from the ordinary signed-out UI.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const AXE = readFileSync(fileURLToPath(new URL('../node_modules/axe-core/axe.min.js', import.meta.url)), 'utf8');
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
export async function roomVoiceUiJourney(page) {
    const original = page.viewport(), records = [], out = process.env.PROXION_SMOKE_LOG_DIR;
    const model = process.env.PROXION_CSS_ACP === '1' ? 'acp' : 'wac';
    if (out) mkdirSync(out, { recursive: true });
    // Debugger evaluation preserves the production app CSP.
    await page.evaluate(AXE);
    try {
        for (const [width, height] of [[1280, 900], [768, 1024], [390, 844], [320, 568]]) {
            await page.evaluate(() => { delete window.__roomVoiceUiGeometry; });
            await page.setViewport({ width, height });
            await page.evaluate(async () => {
                // Off-canvas drawers may still pass over the controls after a
                // breakpoint change even when the chat geometry is stable.
                for (const id of ['sidebar', 'members-panel']) {
                    const element = document.getElementById(id);
                    element.getBoundingClientRect();
                    await Promise.all(element.getAnimations().map(animation => animation.finished.catch(() => {})));
                }
            });
            await page.waitForFunction(() => {
                const key = JSON.stringify(['chat-header', 'voice-channel-panel', 'message-input', 'sidebar'].map(id => {
                    const r = document.getElementById(id).getBoundingClientRect();
                    return [r.x, r.y, r.width, r.height];
                }));
                const stable = window.__roomVoiceUiGeometry === key;
                window.__roomVoiceUiGeometry = key; return stable;
            }, { polling: 'raf', timeout: 10000 });
            const metrics = await page.evaluate(async tags => {
                const elements = [...document.querySelectorAll('#voice-channel-panel button, #voice-channel-panel select, #leave-voice-channel-btn, #message-input')]
                    .filter(e => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden');
                const controls = elements.map(e => {
                    const r = e.getBoundingClientRect();
                    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
                    return { id: e.id, left: r.left, top: r.top, right: r.right, bottom: r.bottom,
                        hit: hit?.closest('button,select,input,textarea')?.id || '', target: hit ? { tag: hit.tagName, id: hit.id, classes: String(hit.className), html: hit.outerHTML.slice(0, 250) } : null };
                });
                const audit = await window.axe.run(document, { runOnly: { type: 'tag', values: tags } });
                return { width: innerWidth, height: innerHeight, documentWidth: document.documentElement.scrollWidth,
                    controls, violations: audit.violations.map(v => ({ id: v.id, impact: v.impact, nodes: v.nodes.map(n => ({ html: n.html, summary: n.failureSummary })) })) };
            }, TAGS);
            records.push(metrics);
            if (out) {
                writeFileSync(resolve(out, `room-voice-ui-${model}.json`), JSON.stringify(records, null, 2) + '\n');
                await page.screenshot({ path: resolve(out, `room-voice-ui-${model}-${width}.png`) });
            }
            assert.deepEqual(metrics.violations, [], `active voice accessibility at ${width}px`);
            assert(metrics.documentWidth <= width, `no horizontal document overflow at ${width}px`);
            for (const control of metrics.controls) {
                assert(control.left >= 0 && control.right <= width && control.top >= 0 && control.bottom <= height,
                    `${control.id} is within ${width}x${height}`);
                assert.equal(control.hit, control.id, `${control.id} is reachable without overlap at ${width}px`);
            }
        }
        // An empty room may fit completely when its participant labels are
        // shorter. Exercise scrolling with real persisted content instead of
        // assuming a particular welcome-card height or changing application CSS.
        await page.click('#message-input');
        for (let line = 1; line <= 12; line++) {
            await page.type('#message-input', `Voice keyboard scroll line ${line}`);
            if (line < 12) {
                await page.keyboard.down('Shift'); await page.keyboard.press('Enter'); await page.keyboard.up('Shift');
            }
        }
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => [...document.querySelectorAll('#message-feed .message')]
            .some(message => message.textContent.includes('Voice keyboard scroll line 1') && message.textContent.includes('Voice keyboard scroll line 12')));
        const populated = await page.evaluate(async tags => (await window.axe.run(document, { runOnly: { type: 'tag', values: tags } })).violations, TAGS);
        assert.deepEqual(populated, [], 'populated compact room remains accessible');
        await page.focus('#voice-channel-mute-btn');
        const before = await page.$eval('#voice-channel-mute-btn', e => e.getAttribute('aria-pressed'));
        await page.keyboard.press('Space');
        await page.waitForFunction(before => document.getElementById('voice-channel-mute-btn').getAttribute('aria-pressed') !== before, {}, before);
        assert.equal(await page.evaluate(() => document.activeElement.id), 'voice-channel-mute-btn');
        await page.keyboard.press('Space');
        const audioOnlyState = await page.evaluate(() => ({
            roomName: document.getElementById('voice-channel-room-name')?.textContent || '',
            fsHidden: !!document.getElementById('vc-fullscreen-btn')?.hidden,
            qualityHidden: !!document.getElementById('vc-quality')?.hidden,
        }));
        assert(audioOnlyState.roomName.includes('Gaming voice'), 'voice panel shows connected room name');
        assert(audioOnlyState.fsHidden && audioOnlyState.qualityHidden, 'audio-only voice channel hides fullscreen and video quality controls');
        for (const id of ['voice-channel-camera-btn', 'voice-channel-screenshare-btn', 'voice-channel-leave-btn']) {
            await page.keyboard.press('Tab');
            assert.equal(await page.evaluate(() => document.activeElement.id), id, 'voice controls have a usable keyboard order');
        }
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => document.activeElement.id), 'message-feed', 'the chat log is reachable after the voice controls');
        const scroll = await page.$eval('#message-feed', feed => {
            feed.scrollTop = 0; return { top: feed.scrollTop, max: feed.scrollHeight - feed.clientHeight };
        });
        assert(scroll.max > 0, 'compact populated room exposes the scrollable chat log');
        await page.keyboard.press('PageDown');
        await page.waitForFunction(top => document.getElementById('message-feed').scrollTop > top, {}, scroll.top);
        console.log('  ✓ the active room passes full-page accessibility, pointer/composer checks at four widths, plus keyboard mute, control navigation and chat scrolling');
    } finally { if (original) await page.setViewport(original); }
}
