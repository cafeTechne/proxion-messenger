import { describe, expect, it } from 'vitest';
import { createPodIo } from './podio.js';
import { startCss, provisionAccount, makeAuthSession } from './scripts/css-harness.mjs';

// Explicit live runs must establish both access models rather than silently skip
// setup failures. Every resource belongs to this disposable local test account.
describe.skipIf(process.env.PROXION_LIVE_POD !== '1')('retained local Solid inbox backlog', () => {
    it.each(['wac', 'acp'])('reaches a later entry under %s without deleting empty resources', async accessControl => {
        const server = await startCss({ accessControl });
        try {
            const account = await provisionAccount(server.url, { email: `backlog-${accessControl}-${Date.now()}@test.example`,
                password: 'fixture-password-123', label: 'backlog' });
            const session = await makeAuthSession(account);
            const io = createPodIo({ fetch: (...args) => session.fetch(...args),
                isLoggedIn: () => true, storageRoot: () => account.storageRoot, webId: () => account.webId });
            const inbox = await io.podEnsureJoinInbox();
            expect(inbox).toBeTruthy();
            const names = Array.from({ length: 220 }, (_, n) => `retained-${String(n).padStart(3, '0')}`);
            for (let start = 0; start < names.length; start += 8) {
                await Promise.all(names.slice(start, start + 8).map(async name => {
                    const response = await session.fetch(inbox + name, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '' });
                    expect(response.ok).toBe(true); await response.text();
                }));
            }
            const created = await session.fetch(inbox + 'zz-valid', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ kind: 'fixture', id: 'later-entry' }) });
            expect(created.ok).toBe(true); await created.text();
            expect(await io.podReadJoins()).toEqual([]);
            expect((await io.podReadJoins()).some(row => row.msg.id === 'later-entry')).toBe(true);
            const retained = await session.fetch(inbox + names[0]);
            expect(retained.status).toBe(200); expect(await retained.text()).toBe('');
            expect(io.podInboxDiagnostics().some(row => row.reason === 'empty')).toBe(true);
        } finally { server.stop(); }
    }, 90000);
});
