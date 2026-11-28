import {describe,it,expect,vi} from 'vitest';
import {readFileSync} from 'node:fs';
const source=readFileSync(new URL('./main.js',import.meta.url),'utf8');
const start=source.indexOf('        async function hydratePodSyncedData(');
const end=source.indexOf('\n        }',start)+10;
const body=source.slice(start,end);
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
function fixture(){
    let scope='account-a',enabled=true;
    const mutes=deferred(),blocks=deferred(),prefs=deferred(),store=new Map();
    const els={'settings-theme':{value:'system'}};
    const deps={podSyncEnabled:()=>enabled,_referenceScope:()=>scope,
        syncSavedFromPod:vi.fn(async()=>{}),podReadMutes:()=>mutes.promise,podReadBlocks:()=>blocks.promise,podReadSettings:()=>prefs.promise,
        mutedThreads:new Set(),muteThread:vi.fn(),_sendServerMute:vi.fn(),blocks:{reconcileFromPod:vi.fn()},
        localStorage:{getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v)},
        SYNCED_PREF_KEYS:['proxion_receipts_enabled','proxion_link_previews_enabled','proxion_theme','proxion_locale'],
        getLocale:()=> 'en',setLocale:vi.fn(),applyTheme:vi.fn(),readThemePref:()=>store.get('proxion_theme')||'system',
        document:{getElementById:id=>els[id]||null}};
    const hydrate=new Function(...Object.keys(deps),body+';return hydratePodSyncedData;')(...Object.values(deps));
    return {deps,store,els,scope:v=>{scope=v;},disable:()=>{enabled=false;},async finish(){mutes.resolve(['old-room']);blocks.resolve(['old-person']);prefs.resolve({'proxion_theme':'dark','proxion_locale':'fr'});await Promise.resolve();},hydrate};
}
describe('pod hydration context',()=>{
    for(const mode of ['account switch','sync disabled']) it(`ignores all late results after ${mode}`,async()=>{
        const f=fixture();const task=f.hydrate();if(mode==='account switch')f.scope('account-b');else f.disable();await f.finish();await task;
        expect(f.deps.muteThread).not.toHaveBeenCalled();expect(f.deps._sendServerMute).not.toHaveBeenCalled();
        expect(f.deps.blocks.reconcileFromPod).not.toHaveBeenCalled();expect(f.store.size).toBe(0);expect(f.deps.setLocale).not.toHaveBeenCalled();
    });
    it('still applies the original account data when current',async()=>{
        const f=fixture(),task=f.hydrate();await f.finish();await task;
        expect(f.deps.muteThread).toHaveBeenCalledWith('old-room');expect(f.deps.blocks.reconcileFromPod).toHaveBeenCalledWith(['old-person']);expect(f.store.get('proxion_locale')).toBe('fr');
    });
    it('keeps a preference edited while its pod read was pending',async()=>{
        const f=fixture(),task=f.hydrate();f.store.set('proxion_theme','light');await f.finish();await task;
        expect(f.store.get('proxion_theme')).toBe('light');
    });
    it('applies a hydrated theme immediately to the UI and picker',async()=>{
        const f=fixture(),task=f.hydrate();await f.finish();await task;
        expect(f.deps.applyTheme).toHaveBeenCalledWith('dark');expect(f.els['settings-theme'].value).toBe('dark');
    });
});
