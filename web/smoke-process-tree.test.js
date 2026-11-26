import { it, expect } from 'vitest';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:net';
import { runSmoke } from './scripts/run-smokes.mjs';

it.skipIf(process.platform === 'win32')('timeout closes a detached descendant server as well as its smoke parent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'proxion-smoke-tree-'));
  const state = join(dir, 'ready.json'), fixture = join(dir, 'parent.cjs');
  let child;
  try {
    const server = `const net=require('node:net'),fs=require('node:fs');const s=net.createServer();s.listen(0,'127.0.0.1',()=>fs.writeFileSync(${JSON.stringify(state)},JSON.stringify({pid:process.pid,port:s.address().port})));`;
    await writeFile(fixture, `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(server)}],{detached:true,stdio:'ignore'});setInterval(()=>{},1000);`);
    const result = await runSmoke(fixture, { timeoutMs: 3000, env: { ...process.env, PROXION_SMOKE_LOG_DIR: dir } });
    child = JSON.parse(await readFile(state, 'utf8'));
    expect(result.status).toBe('failed'); expect(result.out).toContain('timed out');
    const reachable = await new Promise(resolve => {
      const socket = connect(child.port, '127.0.0.1');
      socket.on('connect', () => { socket.destroy(); resolve(true); });
      socket.on('error', () => resolve(false));
    });
    expect(reachable).toBe(false);
  } finally {
    if (child) { try { process.kill(child.pid, 'SIGKILL'); } catch { /* already stopped */ } }
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);
