// Writes the shared key backup v2 fixtures (docs/KEY_BACKUP.md) into
// proxion-messenger-core/tests/fixtures/key-backup-v2/, made with key-backup.js
// and the real Argon2id wasm. Both key-backup.test.js and the Python tests
// (test_key_backup_v2.py) open them. python-code.json is made by the Python
// side instead: python tests/test_key_backup_v2.py
//
//   node scripts/gen-key-backup-fixtures.mjs [file.json ...]
//
// With file names, only those are written (the others keep their bytes).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { argon2idWasm } from '../argon2-worker.js';
import { encryptBackup, deriveBackupKey, generateRecoveryCode, b64u, unb64uStrict, BUCKETS } from '../key-backup.js';

const OUT = fileURLToPath(new URL('../../proxion-messenger-core/tests/fixtures/key-backup-v2/', import.meta.url));
const WASM = readFileSync(fileURLToPath(new URL('../argon2.wasm', import.meta.url)));
const argon2 = (pass, salt, opts) => argon2idWasm(WASM, { pass: pass.slice(), salt, ...opts });
const rand = (n) => b64u(crypto.getRandomValues(new Uint8Array(n)));
const enc = new TextEncoder(), dec = new TextDecoder();

const account = (extra = {}) => ({
    type: 'browser-account', webId: 'https://alice.pod.example/profile/card#me', podRoot: 'https://alice.pod.example/', epoch: 3,
    keys: { ed25519_seed: rand(32), x25519_priv: rand(32), xwing_seed: rand(32), mldsa87_seed: rand(32) },
    pubs: { ed25519: rand(32), x25519: rand(32), xwing: rand(1665), mldsa87: rand(2592) },
    ...extra,
});
const peers = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [
    `https://peer${i}.example/profile/card#me`, { x25519: rand(32), xwing: rand(1665), verified: i % 2 === 0 }]));

const only = process.argv.slice(2);
const write = (name, obj) => { if (!only.length || only.includes(name)) writeFileSync(OUT + name, JSON.stringify(obj, null, 1) + '\n'); };
mkdirSync(OUT, { recursive: true });

// Valid backups: `secret` and every entry of `alt_secrets` open `envelope` to `plaintext`.
const code = generateRecoveryCode();
const codePlain = { v: 2, sections: [account(), { type: 'later-addition', note: 'kept as it is' }] };
const codeEnvelope = await encryptBackup({ plaintextObject: codePlain, secret: code.formatted, secretKind: 'code', argon2 });
const lowerFullWidth = [...code.formatted.toLowerCase()].map(c => c === '-' ? ' ' : String.fromCodePoint(c.codePointAt(0) + 0xfee0)).join('');
write('code.json', { secret: code.formatted, alt_secrets: [code.normalised, lowerFullWidth], plaintext: codePlain, bucket: 16384, envelope: codeEnvelope });

const passPlain = { v: 2, sections: [account({ epoch: 0 })] };
const composed = 'caf\u00e9 \uff52\uff49\uff56\uff45\uff52 \u2460';
write('passphrase.json', {
    secret: composed, alt_secrets: ['cafe\u0301 river 1'], plaintext: passPlain, bucket: 16384,
    envelope: await encryptBackup({ plaintextObject: passPlain, secret: composed, secretKind: 'passphrase', argon2 }),
});

const peersCode = generateRecoveryCode();
const peersPlain = { v: 2, sections: [account({ peers: peers(20) })] };
write('peers-64k.json', {
    secret: peersCode.normalised, alt_secrets: [], plaintext: peersPlain, bucket: 65536,
    envelope: await encryptBackup({ plaintextObject: peersPlain, secret: peersCode.normalised, secretKind: 'code', argon2 }),
});

// Refused backups. kdf_runs says whether the refusal needs Argon2id (only a
// wrong secret does; everything else is refused by the parser first).
const env = JSON.parse(codeEnvelope);
const hdr = dec.decode(unb64uStrict(env.hdr));
const ct = unb64uStrict(env.ct);
const withEnv = (patch) => JSON.stringify({ ...env, ...patch });
const withHdr = (text) => withEnv({ hdr: b64u(enc.encode(text)) });
const flipped = ct.slice(); flipped[100] ^= 1;
write('invalid.json', [
    { name: 'wrong code', secret: generateRecoveryCode().normalised, kdf_runs: true, envelope: codeEnvelope },
    { name: 'passphrase for a code backup', secret: composed, kdf_runs: false, envelope: codeEnvelope },
    { name: 'flipped ciphertext byte', secret: code.normalised, kdf_runs: true, envelope: withEnv({ ct: b64u(flipped) }) },
    { name: 'header with t raised (valid but not authenticated)', secret: code.normalised, kdf_runs: true, envelope: withHdr(hdr.replace('"t":3', '"t":4')) },
    { name: 'header with lowered m', secret: code.normalised, kdf_runs: false, envelope: withHdr(hdr.replace('"m":65536', '"m":32768')) },
    { name: 'code header relabelled as passphrase', secret: code.normalised, kdf_runs: false, envelope: withHdr(hdr.replace('"secret":"code"', '"secret":"passphrase"')) },
    { name: 'unknown header field', secret: code.normalised, kdf_runs: false, envelope: withHdr(hdr.replace('}', ',"version":19}')) },
    { name: 'truncated ciphertext', secret: code.normalised, kdf_runs: false, envelope: withEnv({ ct: b64u(ct.subarray(0, ct.length - 1)) }) },
    { name: 'truncated file', secret: code.normalised, kdf_runs: false, envelope: codeEnvelope.slice(0, codeEnvelope.length - 2) },
    { name: 'unknown envelope field', secret: code.normalised, kdf_runs: false, envelope: withEnv({ webId: 'https://alice.pod.example/profile/card#me' }) },
]);
// Retired X-Wing seeds (browser-retired-xwing): a valid backup, and sections
// that both readers refuse. The refused ones are encrypted here directly, since
// encryptBackup will not write them.
async function encryptUnchecked(sections, secret) {
    const d = await deriveBackupKey({ secret, secretKind: 'code', argon2 });
    const bare = JSON.stringify({ v: 2, sections, pad: '' });
    const bucket = BUCKETS.find(b => b >= enc.encode(bare).length);
    const plain = enc.encode(JSON.stringify({ v: 2, sections, pad: '0'.repeat(bucket - enc.encode(bare).length) }));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const header = enc.encode(JSON.stringify({ v: 2, kdf: { alg: 'argon2id', m: d.kdf.m, t: d.kdf.t, p: d.kdf.p, salt: b64u(d.kdf.salt) }, aead: 'A256GCM', iv: b64u(iv), secret: 'code' }));
    const key = await crypto.subtle.importKey('raw', d.key, { name: 'AES-GCM' }, false, ['encrypt']);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: header, tagLength: 128 }, key, plain));
    return JSON.stringify({ '@type': 'ProxionKeyBackup', v: 2, hdr: b64u(header), ct: b64u(ct) });
}
const retiredCode = generateRecoveryCode();
const seeds = (n) => Array.from({ length: n }, () => rand(32));
const retiredPlain = { v: 2, sections: [account({ epoch: 2 }), { type: 'browser-retired-xwing', seeds: seeds(2) }] };
write('retired.json', {
    secret: retiredCode.formatted, alt_secrets: [retiredCode.normalised], plaintext: retiredPlain, bucket: 16384,
    envelope: await encryptBackup({ plaintextObject: retiredPlain, secret: retiredCode.formatted, secretKind: 'code', argon2 }),
});
if (!only.length || only.includes('retired-invalid.json')) {
    const bad = async (name, extra) => ({ name, secret: retiredCode.normalised, kdf_runs: true,
        envelope: await encryptUnchecked([account(), ...extra], retiredCode.normalised) });
    write('retired-invalid.json', [
        await bad('nine retired seeds', [{ type: 'browser-retired-xwing', seeds: seeds(9) }]),
        await bad('no retired seeds', [{ type: 'browser-retired-xwing', seeds: [] }]),
        await bad('a retired seed of 31 bytes', [{ type: 'browser-retired-xwing', seeds: [rand(31)] }]),
        await bad('a padded retired seed', [{ type: 'browser-retired-xwing', seeds: [rand(32) + '='] }]),
        await bad('an extra member', [{ type: 'browser-retired-xwing', seeds: seeds(1), note: 'x' }]),
        await bad('two retired sections', [{ type: 'browser-retired-xwing', seeds: seeds(1) }, { type: 'browser-retired-xwing', seeds: seeds(1) }]),
    ]);
}
console.log('wrote', OUT);
