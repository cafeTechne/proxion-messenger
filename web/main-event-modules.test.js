import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import * as acorn from 'acorn';

const src = readFileSync(new URL('./main.js', import.meta.url), 'utf8');
const ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module' });

function topLevelAwaits(node, inFunction = false, out = []) {
    if (!node || typeof node.type !== 'string') return out;
    const fn = inFunction || /Function/.test(node.type);
    if (!fn && node.type === 'AwaitExpression') out.push(node.start);
    for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(child => topLevelAwaits(child, fn, out));
        else if (value && typeof value.type === 'string') topLevelAwaits(value, fn, out);
    }
    return out;
}

describe('events-*.js modules split out of handleEvent', () => {
    // Each events module reads main.js names through getters when an event
    // arrives. A top-level await below the event wiring would let an event in
    // while later declarations are still uninitialized, and every getter read
    // of one of them would throw. Keep top-level awaits above the wiring.
    it('main.js has no top-level await after the first handleEvent reference', () => {
        const firstWiring = Math.min(src.indexOf('handleEvent('), src.indexOf('_handleEventAsync('));
        expect(firstWiring).toBeGreaterThan(0);
        for (const at of topLevelAwaits(ast)) expect(at).toBeLessThan(firstWiring);
    });

    it('handleEvent hands every event to the modules', () => {
        const start = src.indexOf('function handleEvent(event) {');
        const body = src.slice(start, src.indexOf('\n        }\n', start));
        for (const name of ['_callFileEvents', '_roomEvents', '_contactEvents', '_accountEvents', '_messageEvents']) {
            expect(body).toContain(name + '(event)');
        }
        expect(body).not.toContain('switch (event.type)');
    });
});
