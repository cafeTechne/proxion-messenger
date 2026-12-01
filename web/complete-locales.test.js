import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { getLocale, initI18n, setLocale, t, tn, LOCALE_META } from './i18n.js';

const read = code => JSON.parse(readFileSync(new URL(`./locales/${code}.json`, import.meta.url)));
const locales = { en: read('en'), fr: read('fr'), de: read('de'), es: read('es') };
afterEach(() => vi.unstubAllGlobals());
function fixture(saved) {
    const storage = new Map([['proxion_locale', saved]]);
    vi.stubGlobal('localStorage', { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) });
    vi.stubGlobal('navigator', { languages: ['en-US'] });
    vi.stubGlobal('fetch', vi.fn(async url => ({ ok: true,
        json: async () => structuredClone(locales[String(url).match(/\/([\w-]+)\.json$/)[1]]) })));
    return storage;
}

it.each([
    ['fr-CA', 'fr', 'Demandes d’accès à un salon en attente de votre décision : 3.', 'Messages privés en attente'],
    ['de-AT', 'de', 'Raumbeitrittsanfragen warten auf deine Entscheidung: 3.', 'Ausstehende Direktnachrichten'],
    ['es-MX', 'es', 'Solicitudes de acceso a salas que esperan tu decisión: 3.', 'Mensajes directos pendientes'],
])('loads %s with translated request counts and pending-message labels', async (saved, code, request, pending) => {
    fixture(saved); await initI18n();
    expect(getLocale()).toBe(code);
    expect(t('join.ownerPending', { count: 3 })).toBe(request);
    expect(t('outbox.title')).toBe(pending);
    expect(t('nativeMedia.progress', { percent: 42 })).not.toContain('{percent}');
    expect(locales[code]._meta.completeKeys).toBe(true);
    expect(LOCALE_META[code].draft).toBe(true);
});

it.each([
    ['fr', '0 vote', '1 vote', '2 votes'],
    ['de', '0 Stimmen', '1 Stimme', '2 Stimmen'],
    ['es', '0 votos', '1 voto', '2 votos'],
])('uses %s plural rules for zero, one and multiple votes', async (code, zero, one, many) => {
    fixture(code); await initI18n();
    expect(tn('poll.votes', 0)).toBe(zero);
    expect(tn('poll.votes', 1)).toBe(one);
    expect(tn('poll.votes', 2)).toBe(many);
});

it.each(['fr', 'de', 'es'])('retains the selected %s locale and its translated privacy confirmation on a fresh initialization', async code => {
    const storage = fixture('en'); await initI18n();
    expect(setLocale(code, { reload: false })).toBe(true);
    expect(storage.get('proxion_locale')).toBe(code);
    await initI18n();
    expect(getLocale()).toBe(code);
    expect(t('dm.transcriptConfirm')).toBe(locales[code]['dm.transcriptConfirm']);
    expect(t('dm.transcriptConfirm')).not.toBe(locales.en['dm.transcriptConfirm']);
    expect(t('forward.private', { name: 'Zoë', peer: 'Alice' })).toContain('\u2068Zoë\u2069');
    expect(t('forward.private', { name: 'Zoë', peer: 'Alice' })).not.toMatch(/\{(name|peer)\}/);
});
