// The modulepreload list in index.html must match the real import graph of main.js.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { currentBlock, preloadList, renderBlock, staticImports } from './scripts/gen-modulepreload.mjs';

const WEB = fileURLToPath(new URL('.', import.meta.url));

describe('modulepreload list', () => {
    it('index.html lists the top layers of the main.js import graph (node scripts/gen-modulepreload.mjs)', () => {
        const html = readFileSync(WEB + 'index.html', 'utf8');
        expect(currentBlock(html)).toBe(renderBlock(preloadList(WEB)));
    });

    it('lists only modules that exist, with the entry first, for any cut', () => {
        const list = preloadList(WEB, { maxDepth: 1, minDepth: 1 });
        expect(list[0]).toBe('main.js');
        expect(list.length).toBeGreaterThan(10);
        for (const file of list) expect(() => readFileSync(WEB + file)).not.toThrow();
    });

    it('reads static imports and re-exports, not dynamic import()', () => {
        const src = "import a from './a.js';\nimport {\n  b,\n} from './b.js';\nexport * from './c.js';\nimport './d.js';\nconst x = await import('./e.js');\nexport const y = './f.js';\n";
        expect(staticImports(src)).toEqual(['./a.js', './b.js', './c.js', './d.js']);
    });
});
