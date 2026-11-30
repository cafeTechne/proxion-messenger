// dmhistory.js — local DM plaintext cache: retention cap, enable switch, clear.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, vi } from 'vitest';

// Control the authenticated account the store namespaces its database by, without
// pulling in the real solid-authn bundle. accountDbName mirrors auth.js: a base
// name when signed out, `${base}::${webId}` when signed in.
const _h = vi.hoisted(() => ({ acct: null }));
vi.mock('./auth.js', () => ({
  accountDbName: (base) => (_h.acct ? `${base}::${_h.acct}` : base),
}));

import {
  dmHistorySave, dmHistoryLoad, dmHistoryClearAll,
  dmHistorySetEnabled, dmHistoryEnabled, planEviction,
  dmHistoryExportRecent, dmHistoryImport, dmHistoryDeleteBefore,
  dmHistorySetDelivery, dmHistoryUndelivered,
  dmHistorySaveFile,
} from './dmhistory.js';
import { createNativeMediaStore } from './native-media-drafts.js';

beforeEach(async () => {
  dmHistorySetEnabled(true);
  _h.acct = null;
  await dmHistoryClearAll();
});

describe('planEviction (pure)', () => {
  it('returns [] when under the cap', () => {
    const rows = [{ message_id: 'a', timestamp: '1' }, { message_id: 'b', timestamp: '2' }];
    expect(planEviction(rows, 5)).toEqual([]);
  });
  it('evicts the OLDEST beyond the cap, keeping the newest N', () => {
    const rows = [
      { message_id: 'm1', timestamp: '2024-01-01' },
      { message_id: 'm3', timestamp: '2024-01-03' },
      { message_id: 'm2', timestamp: '2024-01-02' },
      { message_id: 'm4', timestamp: '2024-01-04' },
    ];
    expect(planEviction(rows, 2).sort()).toEqual(['m1', 'm2']);
  });
  it('handles non-array input', () => {
    expect(planEviction(null, 2)).toEqual([]);
  });
});

describe('dmHistorySave enable switch', () => {
  it('no-ops when disabled', async () => {
    dmHistorySetEnabled(false);
    expect(dmHistoryEnabled()).toBe(false);
    await dmHistorySave({ message_id: 'x', thread_id: 't', content: 'secret' });
    expect(await dmHistoryLoad('t')).toHaveLength(0);
  });
  it('persists when enabled', async () => {
    await dmHistorySave({ message_id: 'x', thread_id: 't', content: 'hi' });
    const rows = await dmHistoryLoad('t');
    expect(rows).toHaveLength(1);
    expect(rows[0].content).toBe('hi');
  });
});

describe('per-thread retention cap', () => {
  it('never keeps more than MAX_PER_THREAD, evicting oldest first', async () => {
    // MAX_PER_THREAD is 2000; write 2003 and assert the 3 oldest are gone.
    for (let i = 0; i < 2003; i++) {
      const msg = {
        message_id: `m${String(i).padStart(5, '0')}`,
        thread_id: 'cap',
        content: `msg ${i}`,
        timestamp: new Date(1700000000000 + i * 1000).toISOString(),
      };
      if (i === 0) expect(await dmHistorySaveFile({ ...msg, from_webid: 'did:key:alice',
        file: { filename: 'retained.txt', mime_type: 'text/plain', size: 1 } }, new Blob(['x']))).toBe(true);
      else await dmHistorySave(msg);
    }
    const rows = await dmHistoryLoad('cap', 0);
    expect(rows.length).toBe(2000);
    // Oldest three (m00000..m00002) evicted; newest retained.
    const ids = new Set(rows.map((r) => r.message_id));
    expect(ids.has('m00000')).toBe(false);
    expect(ids.has('m00002')).toBe(false);
    expect(ids.has('m02002')).toBe(true);
    const blob = await new Promise(resolve => {
      const request = indexedDB.open('proxion-dm-history', 3);
      request.onsuccess = () => {
        const db = request.result, get = db.transaction('native_files').objectStore('native_files').get('m00000');
        get.onsuccess = () => { db.close(); resolve(get.result); };
      };
    });
    expect(blob).toBeUndefined();
    expect(await dmHistorySaveFile({ message_id: 'older-file', thread_id: 'cap', from_webid: 'did:key:alice',
      timestamp: '2000-01-01T00:00:00.000Z', content: 'older file',
      file: { filename: 'older.txt', mime_type: 'text/plain', size: 1 } }, new Blob(['x']))).toBe(false);
    expect(await dmHistorySave({ message_id: 'older-inline-file', thread_id: 'cap', from_webid: 'did:key:alice',
      timestamp: '2000-01-01T00:00:00.000Z', content: 'older inline file',
      file: { filename: 'older.txt', mime_type: 'text/plain', size: 1, data_b64: 'eA==' } }, { requireFile: true })).toBe(false);
  }, 60000);
});

describe('dmHistoryExportRecent / dmHistoryImport (pairing handoff)', () => {
  async function seed(thread, n) {
    for (let i = 0; i < n; i++) {
      await dmHistorySave({
        message_id: `${thread}-${i}`, thread_id: thread, content: `${thread} ${i}`,
        timestamp: new Date(1700000000000 + i * 1000).toISOString(),
      });
    }
  }

  it('caps per thread and keeps the newest', async () => {
    await seed('t1', 5);
    const out = await dmHistoryExportRecent(2, 100);
    const t1 = out.filter((r) => r.thread_id === 't1');
    expect(t1).toHaveLength(2);
    expect(t1.map((r) => r.message_id).sort()).toEqual(['t1-3', 't1-4']); // newest two
  });

  it('caps the total across threads', async () => {
    await seed('a', 4);
    await seed('b', 4);
    const out = await dmHistoryExportRecent(40, 3);
    expect(out).toHaveLength(3);
  });

  it('round-trips through export -> clear -> import', async () => {
    await seed('t', 3);
    const bundle = await dmHistoryExportRecent(40, 400);
    await dmHistoryClearAll();
    expect(await dmHistoryLoad('t')).toHaveLength(0);
    const n = await dmHistoryImport(bundle);
    expect(n).toBe(3);
    const rows = await dmHistoryLoad('t');
    expect(rows.map((r) => r.content)).toEqual(['t 0', 't 1', 't 2']);
  });

  it('import is a no-op when history saving is disabled', async () => {
    const bundle = [{ message_id: 'x', thread_id: 't', content: 'c', timestamp: '2024' }];
    dmHistorySetEnabled(false);
    expect(await dmHistoryImport(bundle)).toBe(0);
    expect(await dmHistoryLoad('t')).toHaveLength(0);
  });
});

describe('dmHistoryDeleteBefore (disappearing-message expiry)', () => {
  it('purges only messages older than the cutoff, only in that thread', async () => {
    // Regression: "disappeared" DMs lived on in the local plaintext cache and,
    // because the merge is local-always-wins, re-rendered on the next open.
    await dmHistorySave({ message_id: 'old', thread_id: 't', content: 'old', timestamp: '2024-01-01T00:00:00Z' });
    await dmHistorySave({ message_id: 'new', thread_id: 't', content: 'new', timestamp: '2024-06-01T00:00:00Z' });
    await dmHistorySave({ message_id: 'other', thread_id: 'u', content: 'x', timestamp: '2024-01-01T00:00:00Z' });
    await dmHistoryDeleteBefore('t', '2024-03-01T00:00:00Z');
    expect((await dmHistoryLoad('t')).map((r) => r.message_id)).toEqual(['new']);
    expect(await dmHistoryLoad('u')).toHaveLength(1); // other threads untouched
  });
});

describe('dmHistoryClearAll', () => {
  it('wipes everything', async () => {
    await dmHistorySave({ message_id: 'a', thread_id: 't1', content: '1' });
    await dmHistorySave({ message_id: 'b', thread_id: 't2', content: '2' });
    await dmHistoryClearAll();
    expect(await dmHistoryLoad('t1')).toHaveLength(0);
    expect(await dmHistoryLoad('t2')).toHaveLength(0);
  });
});

describe('per-account namespacing (cross-account bleed)', () => {
  const A = 'https://a.example/profile/card#me';
  const B = 'https://b.example/profile/card#me';
  it('account B never reads account A cached DM plaintext', async () => {
    _h.acct = A; await dmHistoryClearAll();
    _h.acct = B; await dmHistoryClearAll();
    // Account A caches a decrypted DM with a peer.
    _h.acct = A;
    await dmHistorySave({ message_id: 'm1', thread_id: 'peer', content: 'A secret' });
    expect((await dmHistoryLoad('peer')).map((r) => r.content)).toEqual(['A secret']);
    // Account B opens the SAME peer thread: it must see none of A's rows.
    _h.acct = B;
    expect(await dmHistoryLoad('peer')).toHaveLength(0);
    await dmHistorySave({ message_id: 'm2', thread_id: 'peer', content: 'B note' });
    expect((await dmHistoryLoad('peer')).map((r) => r.content)).toEqual(['B note']);
    // Switching back to A still shows only A's data (each account is isolated).
    _h.acct = A;
    expect((await dmHistoryLoad('peer')).map((r) => r.content)).toEqual(['A secret']);
    // cleanup both account databases
    await dmHistoryClearAll();
    _h.acct = B; await dmHistoryClearAll();
    _h.acct = null;
  });
});

describe('delivery flag (undelivered sends survive a reload)', () => {
  it('retains outbox ownership and reports a committed confirmation flag change', async () => {
    await dmHistorySave({ message_id: 'outbox', thread_id: 'peer', content: 'draft', timestamp: '2026-01-01' }, { delivery: 'pending', outbox: true });
    expect((await dmHistoryUndelivered())[0].outbox_id).toBe('outbox');
    expect(await dmHistorySetDelivery('outbox', null)).toBe(true);
    expect(await dmHistoryUndelivered()).toEqual([]);
    expect((await dmHistoryLoad('peer'))[0].outbox_id).toBe('outbox');
  });

  it('keeps a pending flag until the send is confirmed', async () => {
    await dmHistorySave({ message_id: 'u1', thread_id: 'peer', content: 'hi', timestamp: '2026-01-01' }, { delivery: 'pending' });
    await dmHistorySave({ message_id: 'u2', thread_id: 'peer', content: 'ok', timestamp: '2026-01-02' });
    expect((await dmHistoryUndelivered()).map((r) => r.message_id)).toEqual(['u1']);
    await dmHistorySetDelivery('u1', 'failed');
    expect((await dmHistoryUndelivered())[0].delivery).toBe('failed');
    await dmHistorySetDelivery('u1', null);
    expect(await dmHistoryUndelivered()).toHaveLength(0);
    expect((await dmHistoryLoad('peer')).map((r) => r.content)).toEqual(['hi', 'ok']);
  });

  it('never takes the flag from the message itself, and never creates a record', async () => {
    await dmHistorySave({ message_id: 'u3', thread_id: 'peer', content: 'x', delivery: 'pending' });
    await dmHistorySetDelivery('missing', 'failed');
    expect(await dmHistoryUndelivered()).toHaveLength(0);
    expect(await dmHistoryLoad('peer')).toHaveLength(1);
  });

  it('an imported record arrives without the flag', async () => {
    await dmHistoryImport([{ message_id: 'u4', thread_id: 'peer', content: 'y', delivery: 'pending' }]);
    expect(await dmHistoryUndelivered()).toHaveLength(0);
  });
});

describe('pairing history import account boundary',()=>{
 it('does not import later records into a replacement account',async()=>{
  _h.acct='import-a';const put=IDBObjectStore.prototype.put;
  const spy=vi.spyOn(IDBObjectStore.prototype,'put').mockImplementationOnce(function(...args){const req=put.apply(this,args);req.addEventListener('success',()=>{_h.acct='import-b';});return req;});
  try {await dmHistoryImport([{message_id:'one',thread_id:'pair',content:'private-a'},{message_id:'two',thread_id:'pair',content:'private-a2'}]);expect(await dmHistoryLoad('pair')).toEqual([]);}finally{spy.mockRestore();}
 });
 it('does not count a failed durable write as an imported record',async()=>{
  const spy=vi.spyOn(IDBObjectStore.prototype,'put').mockImplementationOnce(()=>{throw Error('quota');});
  try {expect(await dmHistoryImport([{message_id:'failed-import',thread_id:'pair',content:'x'}])).toBe(0);}finally{spy.mockRestore();}
 });
});

describe('clear-history acknowledgement', () => {
  it('keeps native protocol tombstones and prepared media custody when history is cleared', async () => {
    const media = createNativeMediaStore();
    const id = 'retained-' + crypto.randomUUID();
    await media.insert({ scope: 'device', id, blob: new Blob(['pending source']) });
    await dmHistorySave({ message_id: 'cache-only', thread_id: 'peer', content: 'cached' });
    const db = await new Promise(resolve => { const request = indexedDB.open('proxion-dm-history'); request.onsuccess = () => resolve(request.result); });
    try {
      await new Promise(resolve => {
        const tx = db.transaction('native_state', 'readwrite');
        tx.objectStore('native_state').put({ message_id: id, thread_id: 'peer', deleted: true });
        tx.oncomplete = resolve;
      });
      expect(await dmHistoryClearAll()).toBe(true);
      const retained = await new Promise(resolve => {
        const request = db.transaction('native_state').objectStore('native_state').get(id);
        request.onsuccess = () => resolve(request.result);
      });
      expect(retained.deleted).toBe(true);
      expect((await media.get('device', id)).stage).toBe('source');
      expect(await dmHistoryLoad('peer')).toEqual([]);
    } finally { db.close(); }
  });
  it('reports true only after the stored history is cleared', async () => {
    await dmHistorySave({message_id:'clear-ok',thread_id:'peer',content:'private',timestamp:new Date().toISOString()});
    expect(await dmHistoryClearAll()).toBe(true);
    expect(await dmHistoryLoad('peer')).toEqual([]);
  });
  it('returns false on transaction setup failure and retains the private record', async () => {
    await dmHistorySave({message_id:'clear-refused',thread_id:'peer',content:'private',timestamp:new Date().toISOString()});
    const spy=vi.spyOn(IDBDatabase.prototype,'transaction').mockImplementationOnce(()=>{throw Error('refused');});
    try {expect(await dmHistoryClearAll()).toBe(false);} finally {spy.mockRestore();}
    expect((await dmHistoryLoad('peer')).map(x=>x.message_id)).toContain('clear-refused');
  });
  it('rolls back an earlier clear when the second store refuses', async () => {
    await dmHistorySave({message_id:'clear-atomic',thread_id:'peer',content:'private',timestamp:new Date().toISOString()});
    const clear=IDBObjectStore.prototype.clear;let calls=0;
    const spy=vi.spyOn(IDBObjectStore.prototype,'clear').mockImplementation(function(){if(++calls===2)throw Error('second store refused');return clear.call(this);});
    try {expect(await dmHistoryClearAll()).toBe(false);} finally {spy.mockRestore();}
    expect((await dmHistoryLoad('peer')).map(x=>x.message_id)).toContain('clear-atomic');
  });
});
