// bundle-web.mjs — the production web client: the same files as web/, with the
// ES modules bundled by esbuild into a few minified chunks.
//
//   node scripts/bundle-web.mjs <srcDir> <outDir>      (npm run build -> web/dist)
//
// Entries keep their names, so index.html, the service worker's required list
// and the worker URL in opfs-stream-sink.js need no rewriting:
//   boot.js                the page entry: App Lock screen and its modules
//   main.js                the app, imported by boot.js once the lock is shown
//   opfs-stream-worker.js  the module worker for streamed downloads
//   pq-worker.js           the module worker for post-quantum operations; it
//                          shares the noble chunk with the page
// argon2-worker.js imports nothing, so it stays a plain file, and the .wasm
// modules are copied as they are.
// Shared code goes to chunk-<hash>.js. The bundled source modules are left out
// of outDir, and sw.js gets a SHELL list of what outDir actually serves. The
// output depends only on the input files: the same tree gives the same bytes.
//
// The gateway and the desktop app serve outDir; development serves web/ as is.
import { build } from 'esbuild';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { skipBuildFile } from './build-web.mjs';
import { verifyAuthBundleFiles, verifyPqBundleFiles } from './build-authn.mjs';

export const ENTRIES = ['boot.js', 'main.js', 'opfs-stream-worker.js', 'pq-worker.js'];
const SHELL_BLOCK = /const SHELL = \[([\s\S]*?)\];/;
const CACHE_LINE = /const CACHE = "([^"]+)";/;

export function shellList(swSource) {
    const block = SHELL_BLOCK.exec(swSource);
    if (!block) throw Error('sw.js has no SHELL list');
    return [...block[1].matchAll(/"([^"]+)"/g)].map(m => m[1]);
}

// The bundled worker caches under its own name, so a gateway that switches
// between bundled and plain files never mixes the two in one cache.
export function rewriteShell(swSource, shell) {
    if (!CACHE_LINE.test(swSource)) throw Error('sw.js has no CACHE name');
    return swSource
        .replace(CACHE_LINE, (_, name) => `const CACHE = "${name}-bundle";`)
        .replace(SHELL_BLOCK, () => 'const SHELL = [\n' + shell.map(u => `  "${u}",`).join('\n') + '\n];');
}

const posixRel = (from, to) => relative(from, to).split('\\').join('/');

export async function bundleWeb(srcDir, outDir) {
    srcDir = resolve(srcDir);
    outDir = resolve(outDir);
    if (existsSync(join(srcDir, 'solid-authn.bundle.js'))) await verifyAuthBundleFiles(srcDir);
    if (existsSync(join(srcDir, 'pq.bundle.js'))) await verifyPqBundleFiles(srcDir);
    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });
    // Entry by entry, so an outDir inside srcDir (web/dist) is not copied into itself.
    for (const name of (await readdir(srcDir)).sort()) {
        const from = join(srcDir, name);
        if (from === outDir || skipBuildFile(from)) continue;
        await cp(from, join(outDir, name), { recursive: true, filter: s => !skipBuildFile(s) });
    }

    const result = await build({
        absWorkingDir: srcDir,
        entryPoints: ENTRIES,
        bundle: true,
        splitting: true,
        format: 'esm',
        minify: true,
        sourcemap: false,
        legalComments: 'eof',
        charset: 'utf8',
        entryNames: '[name]',
        chunkNames: 'chunk-[hash]',
        outdir: outDir,
        allowOverwrite: true,
        metafile: true,
        write: true,
        logLevel: 'error',
    });

    const outputs = Object.keys(result.metafile.outputs).map(p => posixRel(outDir, resolve(srcDir, p))).sort();
    const outputSet = new Set(outputs);
    // Source modules now inside a chunk are not served.
    for (const input of Object.keys(result.metafile.inputs)) {
        const name = posixRel(srcDir, resolve(srcDir, input));
        if (name.startsWith('..') || name.startsWith('node_modules/') || outputSet.has(name)) continue;
        await rm(join(outDir, name), { force: true });
    }

    const swPath = join(outDir, 'sw.js');
    const sw = await readFile(swPath, 'utf8');
    const shell = [];
    for (const url of shellList(sw)) {
        if (url === './' || existsSync(join(outDir, url))) shell.push(url);
        else if (!/\.m?js$/.test(url)) throw Error(`sw.js SHELL lists ${url}, which the build does not have`);
    }
    for (const out of outputs) if (!shell.includes(out)) shell.push(out);
    await writeFile(swPath, rewriteShell(sw, shell));
    return { outputs, shell };
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('bundle-web.mjs')) {
    const [srcDir, outDir] = process.argv.slice(2);
    if (!srcDir || !outDir) {
        console.error('usage: node scripts/bundle-web.mjs <srcDir> <outDir>');
        process.exit(2);
    }
    bundleWeb(srcDir, outDir).then(({ outputs }) => {
        console.log(`Bundled Proxion web -> ${outDir} (${outputs.length} files: ${outputs.join(', ')})`);
    }).catch(e => { console.error(e); process.exit(1); });
}
