import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const code = readFileSync(new URL('./sw-register.js', import.meta.url), 'utf8');

function page({ controller }) {
    const listeners = {}, seen = { reloads: 0, registered: null };
    const window = {};
    const navigator = { serviceWorker: {
        controller,
        addEventListener: (type, fn) => { listeners[type] = fn; },
        register: async (url) => { seen.registered = url; },
    } };
    new Function('navigator', 'window', 'location', code)(navigator, window, { reload: () => { seen.reloads++; } });
    return { seen, window, change: () => listeners.controllerchange?.() };
}

describe('an update that arrives while the app is loading', () => {
    it('loads the page again', () => {
        const p = page({ controller: {} });
        p.change();
        expect(p.seen).toEqual({ reloads: 1, registered: 'sw.js' });
    });

    it('leaves a loaded app running', () => {
        const p = page({ controller: {} });
        p.window.proxionLoaded = true;
        p.change();
        expect(p.seen.reloads).toBe(0);
    });

    it('does nothing on a first visit, when there was no earlier version', () => {
        const p = page({ controller: null });
        p.change();
        expect(p.seen.reloads).toBe(0);
    });
});
