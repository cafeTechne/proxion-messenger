import { describe, expect, it } from 'vitest';
import { createPodIo } from './podio.js';
import { startCss, provisionAccount, makeAuthSession } from './scripts/css-harness.mjs';

describe.skipIf(process.env.PROXION_LIVE_POD !== '1')('presence after replacing a local Solid account', () => {
    it.each(['wac', 'acp'])('makes the new heartbeat publicly readable under %s', async accessControl => {
        const server = await startCss({ accessControl });
        try {
            const stamp = Date.now();
            const alice = await provisionAccount(server.url, { email: `presence-a-${stamp}@test.example`, password: 'fixture-password-123', label: 'presence-a' });
            const bob = await provisionAccount(server.url, { email: `presence-b-${stamp}@test.example`, password: 'fixture-password-123', label: 'presence-b' });
            const sessions = [await makeAuthSession(alice), await makeAuthSession(bob)];
            let index = 0;
            const accounts = [alice, bob];
            const io = createPodIo({ fetch: (...args) => sessions[index].fetch(...args),
                isLoggedIn: () => true, storageRoot: () => accounts[index].storageRoot, webId: () => accounts[index].webId });
            expect(await io.podWritePresence('online')).toBe(true);
            const first = await fetch(alice.storageRoot + 'proxion/presence.json');
            expect(first.status).toBe(200); await first.text();
            index = 1;
            expect(await io.podWritePresence('away')).toBe(true);
            const replacement = await fetch(bob.storageRoot + 'proxion/presence.json');
            expect(replacement.status).toBe(200);
            expect((await replacement.json()).status).toBe('away');
        } finally { server.stop(); }
    }, 60000);
});
