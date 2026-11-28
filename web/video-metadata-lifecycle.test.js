import {it,expect,vi,afterEach} from 'vitest';
import {measureMedia} from './media-resize.js';
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();});
function fixture(){
    const revoke=vi.fn(),video={videoWidth:640,videoHeight:480,removeAttribute:vi.fn()};
    vi.stubGlobal('URL',{createObjectURL:()=> 'blob:test',revokeObjectURL:revoke});
    vi.stubGlobal('document',{createElement:()=>video});return {video,revoke};
}
it('clears metadata/error handlers and revokes the URL exactly once',async()=>{
    const f=fixture();const result=measureMedia({type:'video/mp4'});const late=f.video.onloadedmetadata;
    late();expect(await result).toEqual({width:640,height:480});late();
    expect(f.revoke).toHaveBeenCalledTimes(1);expect(f.video.onloadedmetadata).toBeNull();expect(f.video.onerror).toBeNull();
});
it('revokes a URL when video initialization throws',async()=>{
    const f=fixture();Object.defineProperty(f.video,'preload',{set(){throw Error('unsupported');}});
    expect(await measureMedia({type:'video/mp4'})).toBeNull();expect(f.revoke).toHaveBeenCalledTimes(1);
});
it('ignores a metadata callback arriving after timeout',async()=>{
    vi.useFakeTimers();const f=fixture();const result=measureMedia({type:'video/mp4'},{timeoutMs:10});const late=f.video.onloadedmetadata;
    await vi.advanceTimersByTimeAsync(11);expect(await result).toBeNull();late();expect(f.revoke).toHaveBeenCalledTimes(1);
});
