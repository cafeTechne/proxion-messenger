import { describe, expect, it } from 'vitest';
import { browserDmFileBuildMode, parseBrowserDmFileMode, browserDmFileMode } from './browser-dm-file-policy.mjs';
import { injectWebHead } from './scripts/build-web.mjs';
import { legacyDmMediaFixtureHtml } from './scripts/e2e-signin.mjs';

describe('browser DM attachment rollout policy', () => {
    it('makes direct the unconfigured default and distinguishes an explicit outgoing pause', () => {
        expect(browserDmFileBuildMode()).toBe('direct');
        expect(browserDmFileBuildMode('1')).toBe('direct');
        expect(browserDmFileBuildMode('0')).toBe('paused');
    });
    it.each(['', 'true', 'false', 'legacy', ' 1', '1 ', '2', null, false, 1])('refuses an ambiguous build setting: %s', value => {
        expect(() => browserDmFileBuildMode(value)).toThrow('PROXION_DIRECT_FILES');
    });
    it.each([[], [''], [null], ['false'], ['legacy'], ['1', '1'], ['1', '0'], ['0', '1'], undefined].map(markers => [markers]))('fails closed for absent, malformed or conflicting markers: %j', markers => {
        expect(parseBrowserDmFileMode(markers)).toBe('paused');
    });
    it('reserves legacy behavior for a deliberately marked development fixture without a production mode', () => {
        expect(parseBrowserDmFileMode(['1'])).toBe('direct'); expect(parseBrowserDmFileMode(['0'])).toBe('paused');
        expect(parseBrowserDmFileMode([], true)).toBe('legacy');
        expect(parseBrowserDmFileMode(['1'], true)).toBe('direct');
        expect(parseBrowserDmFileMode(['bad'], true)).toBe('paused');
        const doc = values => ({ querySelectorAll: selector => (values[selector] || []).map(content => ({ getAttribute: () => content })) });
        expect(browserDmFileMode(doc({}))).toBe('paused');
        expect(browserDmFileMode(doc({ 'meta[name="proxion-legacy-dm-media-fixture"]': ['1'] }))).toBe('legacy');
        expect(browserDmFileMode(doc({ 'meta[name="proxion-legacy-dm-media-fixture"]': ['1', '1'] }))).toBe('paused');
        expect(browserDmFileMode(doc({ 'meta[name="proxion-direct-files"]': ['1'] }))).toBe('direct');
    });
    it('reconciles prepared HTML modes while retaining exactly one CSP and startup guard', () => {
        const direct = injectWebHead('<head><title>Files</title></head>');
        const paused = injectWebHead(direct, { directFiles: false });
        expect(paused.match(/name="proxion-direct-files"/g)).toHaveLength(1);
        expect(paused).toContain('name="proxion-direct-files" content="0"');
        expect(paused.match(/http-equiv="Content-Security-Policy"/g)).toHaveLength(1);
        expect(paused.match(/<script>/g)).toHaveLength(1);
        expect(injectWebHead(paused)).toBe(direct);
    });
    it('removes compatibility fixture selection when rebuilding a real artifact', () => {
        const fixture = legacyDmMediaFixtureHtml(injectWebHead('<head></head>'));
        expect(fixture).toContain('name="proxion-legacy-dm-media-fixture"');
        expect(fixture).not.toContain('name="proxion-direct-files"');
        const rebuilt = injectWebHead(fixture);
        expect(rebuilt).not.toContain('name="proxion-legacy-dm-media-fixture"');
        expect(rebuilt).toContain('name="proxion-direct-files" content="1"');
    });
});
