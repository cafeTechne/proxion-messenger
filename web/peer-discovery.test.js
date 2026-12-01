import { it, expect, vi } from 'vitest';
import { createPeerDiscovery } from './peer-discovery.js';
function harness() {
 let context='alice', serial=0, socket={readyState:1,send:vi.fn()};
 const timers=[],cancelLater=vi.fn();
 const broker=createPeerDiscovery({getSocket:()=>socket,getContext:()=>context,requestId:()=> 'lookup-'+ ++serial,
 later:fn=>{timers.push(fn);return timers.length;},cancelLater});
 return {...broker,timers,cancelLater,get socket(){return socket;},id:()=>JSON.parse(socket.send.mock.calls.at(-1)[0]).request_id,
 changeContext(){context='bob';},replaceSocket(){socket={readyState:1,send:vi.fn()};}};
}
it('does not settle a replacement discovery with an older response',async()=>{
 const h=harness(),old=h.request('old'),oldId=h.id(),next=h.request('new'),nextId=h.id();let settled=false;next.then(()=>{settled=true;});
 expect(await old).toBe(null);h.receive({type:'peer_discovered',request_id:oldId,address:'old'});await Promise.resolve();expect(settled).toBe(false);
 h.receive({type:'peer_discovered',request_id:nextId,address:'new'});expect((await next).address).toBe('new');
});
it('does not accept a response carrying an unrelated request id',async()=>{
 const h=harness(),pending=h.request('current');let settled=false;pending.then(()=>{settled=true;});
 h.receive({type:'peer_discovered',request_id:'unrelated',address:'other'});await Promise.resolve();expect(settled).toBe(false);h.reset();expect(await pending).toBe(null);
});
it('coalesces the same current lookup without another send',async()=>{
 const h=harness(),first=h.request('peer'),second=h.request('peer');expect(first).toBe(second);expect(h.socket.send).toHaveBeenCalledOnce();h.reset();await first;
});
it('resolves and clears the exact pending timer on success',async()=>{
 const h=harness(),pending=h.request('peer');const event={type:'peer_discovered',request_id:h.id(),did:'peer'};
 expect(h.receive(event)).toBe(true);expect(await pending).toBe(event);expect(h.cancelLater).toHaveBeenCalledWith(1);
});
it.each(['peer_not_found','E_RATE','E_SCHEMA'])('resolves current discovery refusal %s without waiting for timeout',async code=>{
 const h=harness(),pending=h.request('peer');h.receive({type:'error',cmd:'discover_peer',request_id:h.id(),code});expect(await pending).toBe(null);
});
it('does not let a refusal for the old request cancel its replacement',async()=>{
 const h=harness(),old=h.request('old'),oldId=h.id(),next=h.request('new');let settled=false;next.then(()=>{settled=true;});
 h.receive({type:'error',cmd:'discover_peer',request_id:oldId,code:'peer_not_found'});await Promise.resolve();expect(settled).toBe(false);h.reset();await Promise.all([old,next]);
});
it('keeps ordinary legacy replies usable before cancellation',async()=>{
 const h=harness(),pending=h.request('peer');h.receive({type:'peer_discovered',address:'peer'});expect((await pending).address).toBe('peer');
});
it('rejects ambiguous legacy replies after cancelling a lookup on that socket',async()=>{
 const h=harness(),old=h.request('old');h.reset();const next=h.request('new');let settled=false;next.then(()=>{settled=true;});
 h.receive({type:'peer_discovered',address:'old'});await Promise.resolve();expect(settled).toBe(false);h.receive({type:'peer_discovered',request_id:h.id(),address:'new'});expect((await next).address).toBe('new');await old;
});
it('allows clean legacy replies again on a replacement socket',async()=>{
 const h=harness(),old=h.request('old');h.reset();h.replaceSocket();const next=h.request('new');h.receive({type:'peer_discovered',address:'new'});expect((await next).address).toBe('new');await old;
});
it.each(['changeContext','replaceSocket'])('drops a reply after %s',async change=>{
 const h=harness(),pending=h.request('peer'),id=h.id();h[change]();h.receive({type:'peer_discovered',request_id:id});expect(await pending).toBe(null);
});
it('times out and leaves the next tagged request usable',async()=>{
 const h=harness(),old=h.request('old');h.timers[0]();expect(await old).toBe(null);const next=h.request('new');h.receive({type:'peer_discovered',request_id:h.id()});expect(await next).not.toBe(null);
});
it('ignores a late former timeout without cancelling the current request',async()=>{
 const h=harness(),first=h.request('first');h.receive({type:'peer_discovered',request_id:h.id()});await first;
 const next=h.request('next');h.timers[0]();h.receive({type:'peer_discovered',request_id:h.id()});expect(await next).not.toBe(null);
});
it('returns an immediate refusal after synchronous send failure',async()=>{
 const h=harness();h.socket.send.mockImplementation(()=>{throw Error('closed');});expect(await h.request('peer')).toBe(null);expect(h.cancelLater).toHaveBeenCalledWith(1);
});
it('does not send when the socket is closed or the address is empty',async()=>{
 const h=harness();expect(await h.request('')).toBe(null);h.socket.readyState=3;expect(await h.request('peer')).toBe(null);expect(h.socket.send).not.toHaveBeenCalled();
});
it('does not claim another feature error as a discovery reply',()=>{
 const h=harness();expect(h.receive({type:'error',cmd:'other',code:'E_RATE'})).toBe(false);expect(h.receive({type:'other'})).toBe(false);
});
