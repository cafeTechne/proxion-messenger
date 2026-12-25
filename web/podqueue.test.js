// podqueue.test.js: the durable offline queue for room pod
// writes. Enqueue on a failed write, replay in send order on reconnect, dedup by
// id, and stop at the first failure so a still-offline device keeps its backlog.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
    podQueueAdd, podQueueRemove, podQueueList, podQueueCount,
    podQueueClear, podQueueFlush,
} from './podqueue.js';

const entry = (id, over = {}) => ({
    message_id: id, room_id: 'general',
    msg: { content: `c-${id}`, timestamp: `2026-07-26T09:00:0${id.replace(/\D/g, '') || 0}.000Z` },
    ...over,
});

beforeEach(async () => { await podQueueClear(); });

describe('podQueue add / list / remove', () => {
    it('enqueues and lists in send order (queued_at)', async () => {
        await podQueueAdd(entry('a', { queued_at: 100 }));
        await podQueueAdd(entry('b', { queued_at: 50 }));
        await podQueueAdd(entry('c', { queued_at: 150 }));
        expect((await podQueueList()).map(r => r.message_id)).toEqual(['b', 'a', 'c']);
        expect(await podQueueCount()).toBe(3);
    });

    it('dedups by message_id (same id queued twice is one entry)', async () => {
        await podQueueAdd(entry('a', { queued_at: 1 }));
        await podQueueAdd(entry('a', { queued_at: 2 }));
        expect(await podQueueCount()).toBe(1);
    });

    it('ignores malformed entries', async () => {
        await podQueueAdd(null);
        await podQueueAdd({ message_id: 'x' });      // no room_id
        await podQueueAdd({ room_id: 'general' });    // no id
        expect(await podQueueCount()).toBe(0);
    });

    it('keeps the owner container of a joined-room write', async () => {
        await podQueueAdd(entry('j', { container: 'https://owner.example/proxion/rooms/general/' }));
        await podQueueAdd(entry('o'));
        const rows = await podQueueList();
        expect(rows.find(r => r.message_id === 'j').container).toBe('https://owner.example/proxion/rooms/general/');
        expect(rows.find(r => r.message_id === 'o').container).toBeUndefined();
    });

    it('removes a single entry by id', async () => {
        await podQueueAdd(entry('a'));
        await podQueueAdd(entry('b'));
        await podQueueRemove('a');
        expect((await podQueueList()).map(r => r.message_id)).toEqual(['b']);
    });
});

describe('podQueueFlush', () => {
    it('replays in order and removes each entry the write accepts', async () => {
        await podQueueAdd(entry('a', { queued_at: 1 }));
        await podQueueAdd(entry('b', { queued_at: 2 }));
        const seen = [];
        const res = await podQueueFlush(async (row) => { seen.push(row.message_id); return true; });
        expect(seen).toEqual(['a', 'b']);            // send order
        expect(res).toEqual({ flushed: 2, remaining: 0 });
        expect(await podQueueCount()).toBe(0);
    });

    it('stops at the first failure and keeps the ordered backlog', async () => {
        await podQueueAdd(entry('a', { queued_at: 1 }));
        await podQueueAdd(entry('b', { queued_at: 2 }));
        await podQueueAdd(entry('c', { queued_at: 3 }));
        // 'a' succeeds, 'b' fails (still offline): 'b' and 'c' remain, in order.
        const res = await podQueueFlush(async (row) => row.message_id === 'a');
        expect(res.flushed).toBe(1);
        expect(res.remaining).toBe(2);
        expect((await podQueueList()).map(r => r.message_id)).toEqual(['b', 'c']);
    });

    it('treats a throwing write as a failure and keeps the entry', async () => {
        await podQueueAdd(entry('a'));
        const res = await podQueueFlush(async () => { throw new Error('offline'); });
        expect(res.flushed).toBe(0);
        expect(await podQueueCount()).toBe(1);
    });

    it('fires onFlushed for each successfully replayed id', async () => {
        await podQueueAdd(entry('a', { queued_at: 1 }));
        await podQueueAdd(entry('b', { queued_at: 2 }));
        const cleared = [];
        await podQueueFlush(async () => true, (id) => cleared.push(id));
        expect(cleared).toEqual(['a', 'b']);
    });

    it('does not overlap: a flush already running yields to the caller', async () => {
        await podQueueAdd(entry('a'));
        let release;
        const gate = new Promise(r => { release = r; });
        const first = podQueueFlush(async () => { await gate; return true; });
        const second = await podQueueFlush(async () => true);   // runs while first is mid-flight
        expect(second.flushed).toBe(0);                          // yielded, did nothing
        release(true);
        await first;
        expect(await podQueueCount()).toBe(0);                   // first still completed
    });

    it('is a no-op without a write function', async () => {
        await podQueueAdd(entry('a'));
        const res = await podQueueFlush(null);
        expect(res.flushed).toBe(0);
        expect(await podQueueCount()).toBe(1);
    });

    it('drops entries queued by another account and flushes only the current one', async () => {
        const A = 'https://a.example/profile/card#me';
        const B = 'https://b.example/profile/card#me';
        await podQueueAdd(entry('a', { from_webid: A, queued_at: 1 }));
        await podQueueAdd(entry('b', { from_webid: B, queued_at: 2 }));
        await podQueueAdd(entry('c', { from_webid: A, queued_at: 3 }));
        const seen = [];
        const res = await podQueueFlush(async (row) => { seen.push(row.message_id); return true; }, null, A);
        expect(seen).toEqual(['a', 'c']);            // B's entry never written
        expect(res.flushed).toBe(2);
        expect(await podQueueCount()).toBe(0);       // A's flushed, B's dropped
    });

    it('reads from_webid off the queued msg when not set at top level', async () => {
        const A = 'https://a.example/profile/card#me';
        await podQueueAdd({ message_id: 'a', room_id: 'general', msg: { from_webid: A }, queued_at: 1 });
        const seen = [];
        await podQueueFlush(async (row) => { seen.push(row.message_id); return true; }, null, A);
        expect(seen).toEqual(['a']);
    });

    it('flushes a legacy entry with no from_webid as the current account', async () => {
        // entry() records no from_webid; a same-account backlog must still drain.
        await podQueueAdd({ message_id: 'a', room_id: 'general', queued_at: 1 });
        const seen = [];
        await podQueueFlush(async (row) => { seen.push(row.message_id); return true; }, null, 'https://a.example/#me');
        expect(seen).toEqual(['a']);
        expect(await podQueueCount()).toBe(0);
    });
});

describe('podQueueAdd size cap (refuse-new)', () => {
    it('retains pending writes and stops acknowledging/replaying when the account changes during a write', async () => {
        await podQueueAdd(entry('first')); await podQueueAdd(entry('next'));
        let active = true;
        const write = vi.fn(async () => { active = false; return true; }), acknowledged = vi.fn();
        expect(await podQueueFlush(write, acknowledged, null, { current: () => active })).toMatchObject({ flushed: 0, remaining: 2 });
        expect(write).toHaveBeenCalledTimes(1); expect(acknowledged).not.toHaveBeenCalled();
        expect((await podQueueList()).map(row => row.message_id)).toEqual(['first', 'next']);
    });
    it('preserves the existing backlog and refuses new entries when full', async () => {
        // Cap is 200; enqueue 205 and assert the 5 oldest are gone.
        for (let i = 0; i < 205; i++) {
            // queued_at starts at 1: `0 || Date.now()` would make m000 the newest.
            await podQueueAdd({ message_id: `m${String(i).padStart(3, '0')}`, room_id: 'r', queued_at: i + 1 });
        }
        expect(await podQueueCount()).toBe(200);
        const ids = new Set((await podQueueList()).map((r) => r.message_id));
        expect(ids.has('m000')).toBe(true);
        expect(ids.has('m004')).toBe(true);
        expect(ids.has('m005')).toBe(true);    // first kept
        expect(ids.has('m204')).toBe(false);
        expect(await podQueueAdd({ message_id: 'extra', room_id: 'r' })).toBe(false);
        expect(await podQueueAdd({ message_id: 'm000', room_id: 'r', msg: { content: 'updated' } })).toBe(true);
    });
    it('atomically bounds concurrent additions without evicting accepted entries', async () => {
        const results = await Promise.all(Array.from({ length: 210 }, (_, index) => podQueueAdd(entry('parallel-' + index))));
        expect(results.filter(Boolean)).toHaveLength(200); expect(await podQueueCount()).toBe(200);
    });
    it('skips blocked destinations and drains other queued room writes', async () => {
        await podQueueAdd(entry('blocked')); await podQueueAdd(entry('ready'));
        const write = vi.fn(async () => true);
        expect(await podQueueFlush(write, null, null, { canWrite: row => row.message_id !== 'blocked' })).toMatchObject({ flushed: 1, remaining: 1, blocked: 1 });
        expect(write.mock.calls.map(([row]) => row.message_id)).toEqual(['ready']);
        expect((await podQueueList()).map(row => row.message_id)).toEqual(['blocked']);
    });
});

describe('podQueueList when rows cannot be opened', () => {
    it('warns instead of silently reporting an empty backlog', async () => {
        const { createRecordSealer } = await import('./applock-vault.js');
        const { podQueueSetSealer } = await import('./podqueue.js');
        podQueueSetSealer(await createRecordSealer(new Uint8Array(32).fill(0x11)));
        await podQueueAdd(entry('a', { queued_at: 1 }));
        podQueueSetSealer(await createRecordSealer(new Uint8Array(32).fill(0x22)));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            expect(await podQueueList()).toEqual([]);
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not be opened'));
            expect(JSON.stringify(warn.mock.calls)).not.toContain('c-a');
        } finally {
            warn.mockRestore();
            podQueueSetSealer(null, { required: false });
            await podQueueClear();
        }
    });
});
