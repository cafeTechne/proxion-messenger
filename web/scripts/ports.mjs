import { createServer } from 'node:net';

// Ports from listen(0) come from the OS ephemeral range (Linux 32768-60999,
// Windows/macOS 49152+), which browsers, pod servers and federation links also
// draw outgoing connections from, so a closed port is often retaken before the
// gateway binds it. Pick from 20000-32000 instead: below every ephemeral range.
const handedOut = new Set();

function canBind(port) {
  return new Promise((res) => {
    const s = createServer();
    s.once('error', () => res(false));
    s.listen(port, '127.0.0.1', () => s.close(() => res(true)));
  });
}

export async function freePort() {
  for (let i = 0; i < 50; i++) {
    const port = 20000 + Math.floor(Math.random() * 12001);
    if (handedOut.has(port)) continue;
    if (await canBind(port)) { handedOut.add(port); return port; }
  }
  return new Promise((res, rej) => {
    const s = createServer();
    s.once('error', rej);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => { handedOut.add(p); res(p); }); });
  });
}
