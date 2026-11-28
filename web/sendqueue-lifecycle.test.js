import 'fake-indexeddb/auto';
import {it,expect,vi} from 'vitest';
const state=vi.hoisted(()=>({account:'a'}));
vi.mock('./auth.js',()=>({accountDbName:base=>base+'::'+state.account}));
import {sendQueueSave,sendQueueLoad,SEND_QUEUE_STORE} from './sendqueue.js';
it('does not return old-account queued plaintext after a delayed read',async()=>{
    state.account='read-a';await sendQueueSave({key:'old',owner:'did',payload:{content:'private'}});
    const getAll=IDBObjectStore.prototype.getAll;
    const spy=vi.spyOn(IDBObjectStore.prototype,'getAll').mockImplementation(function(){const req=getAll.call(this);req.addEventListener('success',()=>{state.account='read-b';});return req;});
    try {await expect(sendQueueLoad()).rejects.toThrow();} finally {spy.mockRestore();}
});
it('settles an explicitly aborted transaction instead of hanging',async()=>{
    state.account='abort';await sendQueueSave({key:'one'});
    const put=IDBObjectStore.prototype.put;
    const spy=vi.spyOn(IDBObjectStore.prototype,'put').mockImplementationOnce(function(...args){const req=put.apply(this,args);req.addEventListener('success',()=>this.transaction.abort());return req;});
    try {
        const status=await Promise.race([sendQueueSave({key:'two'}).then(()=> 'committed',()=> 'rejected'),new Promise(resolve=>setTimeout(()=>resolve('hung'),100))]);
        expect(status).toBe('rejected');
        expect((await sendQueueLoad()).map(row=>row.key)).toEqual(['one']);
    } finally {spy.mockRestore();}
});
it('allows retry after a synchronous object-store failure',async()=>{
    state.account='retry';await sendQueueSave({key:'one'});
    const spy=vi.spyOn(IDBObjectStore.prototype,'put').mockImplementationOnce(()=>{throw Error('quota');});
    try {await expect(sendQueueSave({key:'two'})).rejects.toThrow('quota');} finally {spy.mockRestore();}
    await sendQueueSave({key:'two'});expect((await sendQueueLoad()).map(row=>row.key)).toEqual(['one','two']);
});

it('does not let an older failed database open invalidate the new account cache',async()=>{
    const requests=[];const open=vi.fn(()=>{const req={error:Error('open failed')};requests.push(req);return req;});
    vi.stubGlobal('indexedDB',{open});
    state.account='open-a';const a=sendQueueLoad().catch(()=>null);
    state.account='open-b';const b=sendQueueLoad().catch(()=>null);
    let c;
    try {requests[0].onerror();await a;c=sendQueueLoad().catch(()=>null);expect(open).toHaveBeenCalledTimes(2);}
    finally {for(const req of requests.slice(1))req.onerror();await Promise.all([b,c]);vi.unstubAllGlobals();}
});
