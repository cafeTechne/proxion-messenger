import { readPodCapacity } from './pod-capacity.js';
import { formatFileSize } from './util.js';
import { t } from './i18n.js';

export function createPodCapacityUi({ getContext, doc = document }) {
    let generation = 0, displayed = null, pending = null;
    const el = suffix => doc.getElementById('pod-capacity-' + suffix);
    function render(result) {
        for (const key of ['used', 'limit', 'remaining']) if (el(key)) el(key).textContent = result?.[key] == null ? t('storage.unknown') : formatFileSize(result[key]);
        if (el('source')) el('source').textContent = result?.source || '';
        if (el('status')) el('status').textContent = t(result?.level === 'full' ? 'storage.full' : result?.level === 'low' ? 'storage.low' : result?.ok && result.level !== 'unknown' ? 'storage.reported' : 'storage.notReported');
    }
    function reset() { generation++; pending?.abort(); pending = null; displayed = null; render(); }
    function sync() {
        const ctx = getContext(), scope = ctx ? ctx.actor + '\n' + ctx.root : null;
        if (scope !== displayed) reset();
        displayed = scope;
        if (el('refresh')) el('refresh').disabled = !ctx;
    }
    async function refresh() {
        sync(); const ctx = getContext(); if (!ctx) return;
        pending?.abort(); pending = new AbortController(); const token = ++generation;
        const current = () => token === generation && ctx.current();
        render(); if (el('status')) el('status').textContent = t('storage.loading');
        const result = await readPodCapacity({ ...ctx, current, signal: pending.signal });
        if (current()) render(result);
    }
    el('refresh')?.addEventListener('click', refresh);
    return { refresh, reset, sync };
}
