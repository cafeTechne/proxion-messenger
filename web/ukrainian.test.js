import { it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { initI18n, getLocale, setLocale, tn, LOCALE_META } from './i18n.js';
const en = JSON.parse(readFileSync(new URL('./locales/en.json', import.meta.url)));
const uk = JSON.parse(readFileSync(new URL('./locales/uk.json', import.meta.url)));
afterEach(() => vi.unstubAllGlobals());
function fixture(saved = 'uk') {
    vi.stubGlobal('localStorage', { getItem: () => saved, setItem: (_, value) => { saved = value; } });
    vi.stubGlobal('navigator', { languages: ['uk-UA'] });
    const fetch = vi.fn(async url => ({ ok: true, json: async () => ({ ...(String(url).endsWith('/uk.json') ? uk : en) }) }));
    vi.stubGlobal('fetch', fetch); return fetch;
}
it('replaces retired Russian with Ukrainian in selectable locales and preserves full key/placeholder coverage', () => {
    expect(LOCALE_META.ru).toBeUndefined(); expect(LOCALE_META.uk.name).toBe('Українська');
    for (const [key, value] of Object.entries(en)) {
        if (typeof value !== 'string') continue;
        expect(typeof uk[key], key).toBe('string');
        expect((uk[key].match(/\{\w+\}/g) || []).sort(), key).toEqual((value.match(/\{\w+\}/g) || []).sort());
    }
});
it.each(['uk-UA', ' UK_ua '])('normalizes saved regional locale %s', async saved => {
    const fetch = fixture(saved); await initI18n(); expect(getLocale()).toBe('uk');
    expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/uk.json'))).toBe(true);
});
it('falls back from the removed locale to browser preferences without fetching it', async () => {
    const fetch = fixture('ru'); await initI18n(); expect(getLocale()).toBe('uk');
    expect(fetch.mock.calls.some(([url]) => String(url).includes('/ru.json'))).toBe(false);
});
it.each([[0,'0 голосів'],[1,'1 голос'],[2,'2 голоси'],[5,'5 голосів'],[11,'11 голосів'],[21,'21 голос'],[22,'22 голоси'],[25,'25 голосів'],[1.5,'1.5 голосу']])('uses Ukrainian voting plural for %s', async (count, expected) => {
    fixture(); await initI18n(); expect(tn('poll.votes', count)).toBe(expected);
});
it('does not reload or notify after a rejected language save', () => {
    fixture(); const reload = vi.fn(); vi.stubGlobal('location', { reload });
    vi.stubGlobal('localStorage', { setItem() { throw Error('denied'); }, getItem: () => 'en' });
    expect(setLocale('uk')).toBe(false); expect(reload).not.toHaveBeenCalled();
});
it('rejects unsupported language choices without persisting them', () => {
    const storage = { getItem: () => 'en', setItem: vi.fn() }; vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('location', { reload: vi.fn() });
    expect(setLocale('not-a-locale')).toBe(false); expect(storage.setItem).not.toHaveBeenCalled();
});

it('does not reload when storage silently fails to retain the chosen language', () => {
    const reload = vi.fn(); vi.stubGlobal('location', { reload });
    vi.stubGlobal('localStorage', { setItem() {}, getItem: () => 'en' });
    expect(setLocale('uk')).toBe(false); expect(reload).not.toHaveBeenCalled();
});
