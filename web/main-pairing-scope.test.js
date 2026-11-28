import {it,expect} from 'vitest';
import {readFileSync} from 'node:fs';
it('keeps pairing stable during transport initialization while invalidating account changes',()=>{
 const source=readFileSync(new URL('./main.js',import.meta.url),'utf8');
 const expression=/const pairing = createPairing\(\{\s*getScope: \(\) => ([^\n]+),/.exec(source)[1];
 let epoch=1,transport=1;
 const get=new Function('authContext','selfWebId','clientDid','_referenceScope','_delegationCert',`return () => ${expression};`)(()=>({epoch}),'did:account','did:device',()=>`${epoch}-${transport}`,null);
 const original=get();transport++;expect(get()).toBe(original);epoch++;expect(get()).not.toBe(original);
});
