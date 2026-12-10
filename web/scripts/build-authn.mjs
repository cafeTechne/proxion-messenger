// npm ci, then npm run build:authn. CI uses --check without rewriting files.
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sha = data => createHash('sha256').update(data).digest('hex');
// Each vendored bundle: its served file, provenance manifest and entry source.
export const VENDOR_BUNDLES = Object.freeze([
    { label: 'Authentication', bundleName: 'solid-authn.bundle.js', manifestName: 'solid-authn.provenance.json', entry: 'vendor-src/solid-authn.js' },
    { label: 'Post-quantum', bundleName: 'pq.bundle.js', manifestName: 'pq.provenance.json', entry: 'vendor-src/pq.js' },
]);

async function verifyBundle(directory, { label, bundleName, manifestName, entry }) {
    const manifest = JSON.parse(await readFile(resolve(directory, manifestName), 'utf8'));
    for (const [name, expected] of [[bundleName, manifest.bundle_sha256], ['package-lock.json', manifest.lock_sha256], [entry, manifest.entry_sha256]]) {
        if (sha(await readFile(resolve(directory, name))) !== expected) throw Error(`${label} bundle provenance mismatch: ${name}`);
    }
}

export async function verifyAuthBundleFiles(directory) { return verifyBundle(directory, VENDOR_BUNDLES[0]); }
export async function verifyPqBundleFiles(directory) { return verifyBundle(directory, VENDOR_BUNDLES[1]); }

async function generate() {
    for (const bundle of VENDOR_BUNDLES) await generateBundle(bundle);
}

async function generateBundle({ label, bundleName, manifestName, entry }) {
    const { build, version } = await import('esbuild');
    const result = await build({
        absWorkingDir: WEB, entryPoints: [entry],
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
        lock_sha256: sha(lock), entry_sha256: inputs[entry],
        bundle_sha256: sha(bytes), inputs,
    };
    const encoded = JSON.stringify(manifest, null, 2) + '\n';
    if (process.argv.includes('--check')) {
        if (!Buffer.from(bytes).equals(await readFile(resolve(WEB, bundleName))) ||
            encoded !== await readFile(resolve(WEB, manifestName), 'utf8')) {
            throw Error(`${label} bundle is stale. Run npm ci and npm run build:authn.`);
        }
        console.log(`${label} bundle and locked-source provenance match.`);
    } else {
        await writeFile(resolve(WEB, bundleName), bytes);
        await writeFile(resolve(WEB, manifestName), encoded);
        console.log(`Built ${bundleName} (${bytes.length} bytes).`);
    }
}

if (resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
    generate().catch(error => { console.error(error.message); process.exitCode = 1; });
}
