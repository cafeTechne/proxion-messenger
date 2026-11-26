// Disposable HTTP gateways for multi-primary browser acceptance. The explicit
// loopback relay allowance is confined to this test process and data directory.
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const REPO = fileURLToPath(new URL('../../', import.meta.url));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise((resolve, reject) => {
    const server = createServer(); server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); });
});
const up = port => new Promise(resolve => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => { socket.destroy(); resolve(false); });
});
export async function federatedGateway(label, { allowedOrigins } = {}) {
    const httpPort = await freePort(), wsPort = await freePort();
    const dir = await mkdtemp(join(tmpdir(), 'proxion-forward-' + label + '-'));
    const env = { ...process.env, PROXION_DATA_DIR: dir, PROXION_HOST: '127.0.0.1',
        PROXION_HTTP_PORT: String(httpPort), PROXION_WS_PORT: String(wsPort), PROXION_REQUIRE_AUTH: '0',
        PROXION_PUBLIC_URL: '', PROXION_WEB_DIR: join(REPO, 'web'), PROXION_CSS_URL: '', PROXION_CSS_EMAIL: '', PROXION_CSS_PASSWORD: '',
        PROXION_ALLOW_PRIVATE_RELAY: '1', PROXION_ALLOW_INSECURE_FEDERATION: '1',
        ...(allowedOrigins ? { PROXION_ALLOWED_ORIGINS: allowedOrigins } : {}) };
    let processHandle, log = '';
    async function stopProcess() {
        const child = processHandle;
        if (!child || child.exitCode !== null) return;
        const stopped = new Promise(resolve => child.once('exit', resolve));
        child.kill(); await Promise.race([stopped, sleep(3000)]);
        if (child.exitCode === null) { child.kill('SIGKILL'); await stopped; }
    }
    async function start() {
        log = ''; let error;
        processHandle = spawn(process.env.PROXION_PYTHON || 'python', ['scripts/run_test_gateway.py'], { cwd: REPO, env });
        processHandle.on('error', value => { error = value; });
        processHandle.stdout.on('data', data => { log += data; }); processHandle.stderr.on('data', data => { log += data; });
        const deadline = Date.now() + 30000;
        while (Date.now() < deadline) {
            if (error || processHandle.exitCode !== null) break;
            if (log.includes('PROXION_GATEWAY_READY') && await up(httpPort)) return;
            await sleep(200);
        }
        throw Error(label + ' gateway failed: ' + (error?.message || log.slice(-1000)));
    }
    const stop = async () => { await stopProcess(); await rm(dir, { recursive: true, force: true }); };
    try { await start(); }
    catch (error) { await stop(); throw error; }
    return { url: `http://127.0.0.1:${httpPort}/`, stop,
        restart: async () => { await stopProcess(); await start(); }, log: () => log };
}
