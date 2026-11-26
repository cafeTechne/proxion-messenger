import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execute = promisify(execFile);

async function processes() {
  const { stdout } = await execute('ps', ['-axo', 'pid=,ppid=,lstart='], { timeout: 2000 });
  return new Map(stdout.trim().split('\n').map(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    return match ? [Number(match[1]), { parent: Number(match[2]), identity: match[3] }] : [0, {}];
  }));
}
function descendants(rows, root) {
  const selected = new Map();
  if (rows.has(root)) selected.set(root, rows.get(root));
  let changed = true;
  while (changed) {
    changed = false;
    for (const [pid, row] of rows) if (!selected.has(pid) && selected.has(row.parent)) {
      selected.set(pid, row); changed = true;
    }
  }
  return selected;
}
function signal(pid, name) {
  try { process.kill(pid, name); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

// Chrome may start its own process group. Snapshot descendants as well as the
// runner group; start times guard against signalling a reused process id.
export async function terminateSmokeTree(child, { graceMs = 1000 } = {}) {
  if (!Number.isSafeInteger(child.pid) || child.pid <= 1) { child.kill(); return; }
  if (process.platform === 'win32') {
    await execute('taskkill', ['/PID', String(child.pid), '/T', '/F'], { timeout: 5000 });
    return;
  }
  const before = descendants(await processes(), child.pid);
  signal(-child.pid, 'SIGTERM');
  for (const pid of before.keys()) signal(pid, 'SIGTERM');
  await new Promise(resolve => setTimeout(resolve, graceMs));
  const after = await processes();
  for (const [pid, row] of descendants(after, child.pid)) before.set(pid, row);
  for (const [pid, row] of before) if (after.get(pid)?.identity === row.identity) {
    signal(-pid, 'SIGKILL'); signal(pid, 'SIGKILL');
  }
}
