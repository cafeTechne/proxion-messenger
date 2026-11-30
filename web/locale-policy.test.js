import { it, expect } from 'vitest';
import { localeCoverage } from './scripts/locale-policy.mjs';
it('identifies missing strings and substituted dynamic parameters', () => {
    const result = localeCoverage({ greeting: 'Hello {name}', absent: 'Missing' }, { greeting: 'Привіт {user}' });
    expect(result.missing).toEqual(['absent']);
    expect(result.placeholderMismatches).toEqual(['greeting']);
});
it('allows language-specific plural count forms while preserving other parameters', () => {
    const result = localeCoverage({ 'items.one': 'One item for {name}', 'items.other': '{count} items for {name}' },
        { 'items.one': '{count} для {name}', 'items.other': '{count} для {name}', 'items.few': '{count} для {name}' });
    expect(result).toEqual({ missing: [], placeholderMismatches: [] });
});
