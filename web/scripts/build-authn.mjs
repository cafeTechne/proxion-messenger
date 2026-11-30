// npm ci, then npm run build:authn. CI uses --check without rewriting files.
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sha = data => createHash('sha256').update(data).digest('hex');
const bundleName = 'solid-authn.bundle.js';
const manifestName = 'solid-authn.provenance.json';

export async function verifyAuthBundleFiles(directory) {
    const manifest = JSON.parse(await readFile(resolve(directory, manifestName), 'utf8'));
    for (const [name, expected] of [[bundleName, manifest.bundle_sha256], ['package-lock.json', manifest.lock_sha256], ['vendor-src/solid-authn.js', manifest.entry_sha256]]) {
        if (sha(await readFile(resolve(directory, name))) !== expected) throw Error(`Authentication bundle provenance mismatch: ${name}`);
    }
}

async function generate() {
    const { build, version } = await import('esbuild');
    const result = await build({
        absWorkingDir: WEB, entryPoints: ['vendor-src/solid-authn.js'],
        bundle: true, platform: 'browser', format: 'esm', target: 'es2020',
        legalComments: 'inline', write: false, metafile: true,
        outfile: bundleName,
    });
    const bytes = result.outputFiles[0].contents;
    const lock = await readFile(resolve(WEB, 'package-lock.json'));
    const inputs = {};
    for (const name of Object.keys(result.metafile.inputs).sort()) inputs[name] = sha(await readFile(resolve(WEB, name)));
    const manifest = {
        schema: 1, esbuild: version,
        lock_sha256: sha(lock), entry_sha256: inputs['vendor-src/solid-authn.js'],
        bundle_sha256: sha(bytes), inputs,
    };
    const encoded = JSON.stringify(manifest, null, 2) + '\n';
    if (process.argv.includes('--check')) {
        if (!Buffer.from(bytes).equals(await readFile(resolve(WEB, bundleName))) ||
            encoded !== await readFile(resolve(WEB, manifestName), 'utf8')) {
            throw Error('Authentication bundle is stale. Run npm ci and npm run build:authn.');
        }
        console.log('Authentication bundle and locked-source provenance match.');
    } else {
        await writeFile(resolve(WEB, bundleName), bytes);
        await writeFile(resolve(WEB, manifestName), encoded);
        console.log(`Built ${bundleName} (${bytes.length} bytes).`);
    }
}

if (resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
    generate().catch(error => { console.error(error.message); process.exitCode = 1; });
}
