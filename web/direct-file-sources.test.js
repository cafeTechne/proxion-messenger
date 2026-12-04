import { describe, expect, it } from 'vitest';
import { directHistorySource, canReleaseDirectSource, canReselectDirectSource } from './direct-file-sources.js';
import { offer, alice, bob } from './scripts/direct-file-fixtures.mjs';
async function record() {
    const value = await offer(), message = { message_id: value.transferId, thread_id: bob.webId, from_webid: alice.webId, e2e: false,
        file: { filename: value.file.name, mime_type: value.file.mime, size: value.file.size, _directHash: value.file.digest, _directKind: 'file', data_b64: btoa('direct bytes stay local') } };
    return { value, message };
}
describe('verified history sources', () => {
    it('reads exact local bytes only with matching conversation, device-owned offer and manifest metadata', async () => {
        const { value, message } = await record(); expect(await (await directHistorySource(message, value, alice)).text()).toBe('direct bytes stay local');
        for (const changed of [{ ...message, thread_id: alice.webId }, { ...message, from_webid: bob.webId }, { ...message, e2e: true },
            { ...message, file: { ...message.file, data_b64: btoa('x'.repeat(value.file.size)) } }, { ...message, file: { ...message.file, unavailable: true } }])
            expect(await directHistorySource(changed, value, alice)).toBe(null);
        expect(await directHistorySource(message, value, alice, () => false)).toBe(null);
        expect(await directHistorySource({ ...message, thread_id: alice.webId }, value, { ...alice, deviceId: bob.deviceId })).toBe(null);
    });
    it('rejects missing, malformed, overlong and noncanonical bytes before treating history as custody', async () => {
        const { value, message } = await record();
        for (const data_b64 of [undefined, '', '!'.repeat(message.file.data_b64.length), message.file.data_b64 + ' ', message.file.data_b64.replace(/=$/, 'A')])
            expect(await directHistorySource({ ...message, file: { ...message.file, data_b64 } }, value, alice)).toBe(null);
    });
    it('keeps active work, save jobs and pending control confirmations out of cache cleanup', () => {
        const base = { role: 'sender', retainedSource: true, sourceAvailable: true, phase: 'delivered', historySaved: true };
        expect(canReleaseDirectSource(base)).toBe(true);
        for (const extra of [{ phase: 'waiting-peer' }, { phase: 'connecting' }, { busy: true }, { savingHistory: true }, { receiptPending: true }, { endPending: true }, { historySaved: false }])
            expect(canReleaseDirectSource({ ...base, ...extra })).toBe(false);
        expect(canReselectDirectSource({ ...base, sourceAvailable: false })).toBe(true);
        expect(canReselectDirectSource({ ...base, role: 'recipient', sourceAvailable: false })).toBe(false);
        expect(canReselectDirectSource({ ...base, sourceAvailable: false, recoveryCheckpointComplete: true })).toBe(false);
    });
});
