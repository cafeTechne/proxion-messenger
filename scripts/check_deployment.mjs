// Read-only deployment parity check. Never signs in or reads account resources.
import { createHash } from 'node:crypto';
const [base, expected] = process.argv.slice(2);
if (!base || !/^[a-f0-9]{40}$/.test(expected || '')) {
    console.error('Usage: node scripts/check_deployment.mjs <app-url> <expected-40-character-sha>');
    process.exit(2);
}
const root = new URL(base);
if (root.protocol !== 'https:') throw Error('Deployment check requires HTTPS');
const result = { checked_at: new Date().toISOString(), app: root.href, expected, parity: false, assets: {} };
async function read(name, limit = 2 * 1024 * 1024) {
    const response = await fetch(new URL(name, root), { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw Error(`${name}: HTTP ${response.status}`);
    const chunks = []; let size = 0;
    for await (const chunk of response.body) {
        size += chunk.length;
        if (size > limit) throw Error(`${name}: exceeds metadata check budget`);
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}
try {
    const manifest = JSON.parse((await read('build-info.json', 32768)).toString('utf8'));
    result.revision = manifest.revision;
    let matches = manifest.schema === 1 && manifest.revision === expected;
    for (const name of ['index.html', 'sw.js', 'main.js', 'solid-authn.bundle.js', 'clientid.jsonld']) {
        const actual = createHash('sha256').update(await read(name)).digest('hex');
        result.assets[name] = { sha256: actual, matches: actual === manifest.assets?.[name] };
        matches &&= result.assets[name].matches;
    }
    result.parity = matches;
} catch (error) { result.error = error.message; }
console.log(JSON.stringify(result, null, 2));
if (!result.parity) process.exitCode = 1;
