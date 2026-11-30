const parameters = value => new Set([...String(value).matchAll(/\{(\w+)\}/g)].map(match => match[1]));
export function localeCoverage(english, translated) {
    const missing = Object.keys(english).filter(key => key !== '_meta' && !Object.hasOwn(translated, key));
    const placeholderMismatches = [];
    for (const [key, value] of Object.entries(translated)) {
        if (key === '_meta' || typeof value !== 'string') continue;
        const source = english[key] ?? english[key.replace(/\.(few|many|two|zero)$/, '.other')];
        if (typeof source !== 'string') continue;
        const expected = parameters(source), actual = parameters(value);
        // tn() supplies count even when a language's singular spells out one.
        if (/\.(one|other|few|many|two|zero)$/.test(key)) { expected.delete('count'); actual.delete('count'); }
        if (expected.size !== actual.size || [...expected].some(parameter => !actual.has(parameter))) placeholderMismatches.push(key);
    }
    return { missing, placeholderMismatches };
}
