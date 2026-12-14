import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Exercise the real settings confirmation and browser download in both hosts.
// The fixture is local history only and is removed without sending a message.
export async function historyTranscriptJourney(page, { downloadDirectory } = {}) {
    const dlBase = join(homedir(), 'Downloads');
    if (!downloadDirectory) await mkdir(dlBase, { recursive: true });
    const directory = downloadDirectory || await mkdtemp(join(dlBase, 'proxion-transcript-'));
    const session = downloadDirectory ? null : await page.browser().target().createCDPSession();
    const id = 'transcript-fixture-' + Date.now();
    try {
        if (session) await session.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: directory, eventsEnabled: true });
        const account = await page.evaluate(async messageId => {
            const { dmHistorySave } = await import('./dmhistory.js');
            const { boundWebId } = await import('./auth.js');
            if (!await dmHistorySave({ message_id: messageId, thread_id: 'transcript-fixture-thread',
                content: 'transcript readable text', from_webid: 'https://fixture.example/#me',
                file: { filename: 'fixture.txt', mime_type: 'text/plain', size: 6, data_b64: 'c2VjcmV0' } })) throw Error('fixture history did not commit');
            return boundWebId();
        }, id);
        await page.click('#settings-btn');
        await page.click('[data-settings-target="settings-sec-privacy"]');
        await page.click('#settings-dm-transcript-btn');
        assert.equal(await page.$eval('#confirm-ok', button => button.disabled), true, 'plaintext acknowledgement required');
        await page.click('#confirm-cancel');
        assert.deepEqual(await readdir(directory), [], 'cancel does not download');
        await page.click('#settings-dm-transcript-btn');
        await page.click('#confirm-check');
        await page.click('#confirm-ok');
        const deadline = Date.now() + 10000;
        let filename;
        while (Date.now() < deadline) {
            filename = (await readdir(directory)).find(name => /^proxion-dm-transcript-.*\.json$/.test(name));
            if (filename) break;
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        assert.ok(filename, 'transcript file downloaded');
        const transcript = JSON.parse(await readFile(join(directory, filename), 'utf8'));
        assert.equal(transcript.format, 'proxion-dm-transcript');
        assert.equal(transcript.version, 1);
        if (account) assert.equal(transcript.account, account);
        const row = transcript.messages.find(message => message.message_id === id);
        assert.equal(row?.content, 'transcript readable text');
        assert.deepEqual(row.file, { bytes_included: false, filename: 'fixture.txt', mime_type: 'text/plain', size: 6 });
        assert.ok(!JSON.stringify(transcript).includes('c2VjcmV0'), 'retained attachment bytes excluded');
        await page.click('#settings-cancel-btn');
        console.log('  ✓ DM transcript downloads after explicit acknowledgement, with text and file descriptions only');
    } finally {
        await page.evaluate(async messageId => { const { dmHistoryDelete } = await import('./dmhistory.js'); await dmHistoryDelete(messageId); }, id).catch(() => {});
        await session?.detach();
        if (!downloadDirectory) await rm(directory, { recursive: true, force: true });
    }
}
