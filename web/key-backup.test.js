// Key backup v2 (docs/KEY_BACKUP.md) through the real Argon2id wasm at the real
// v2 parameters (64 MiB, t=3 for codes, t=4 for passphrases).
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { argon2idWasm } from './argon2-worker.js';
import {
    generateRecoveryCode, normaliseCode, formatCode, encryptBackup, decryptBackup, deriveBackupKey,
    parseEnvelope, parseHeader, bucketFor, accountSection, b64u, unb64uStrict,
    KeyBackupError, KeyBackupAccountMismatchError, CODE_ALPHABET, CODE_LENGTH, CODE_BITS, BUCKETS,
    KEY_BACKUP_INFO,
} from './key-backup.js';

const WASM = readFileSync(fileURLToPath(new URL('./argon2.wasm', import.meta.url)));
const realArgon2 = vi.fn((pass, salt, opts) => argon2idWasm(WASM, { pass: pass.slice(), salt, ...opts }));
const enc = new TextEncoder(), dec = new TextDecoder();
const rand = (n) => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i += 65536) crypto.getRandomValues(out.subarray(i, i + 65536));
    return b64u(out);
};
const WEBID = 'https://alice.pod.example/profile/card#me';

function account(extra = {}) {
    return {
        type: 'browser-account', webId: WEBID, podRoot: 'https://alice.pod.example/', epoch: 3,
        keys: { ed25519_seed: rand(32), x25519_priv: rand(32), xwing_seed: rand(32), mldsa87_seed: rand(32) },
        pubs: { ed25519: rand(32), x25519: rand(32), xwing: rand(1665), mldsa87: rand(2592) },
        ...extra,
    };
}
const peers = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [
    `https://peer${i}.example/profile/card#me`, { x25519: rand(32), xwing: rand(1665), verified: i % 2 === 0 }]));

const B64U = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
// 16 bytes leave 4 unused bits in the last character; set one of them.
const trailingBits = (v) => v.slice(0, -1) + B64U[B64U.indexOf(v.at(-1)) | 1];
const parsed = (envelope) => JSON.parse(envelope);
const withEnv = (envelope, patch) => JSON.stringify({ ...parsed(envelope), ...patch });
const hdrText = (envelope) => dec.decode(unb64uStrict(parsed(envelope).hdr));
const withHdr = (envelope, text) => withEnv(envelope, { hdr: b64u(enc.encode(text)) });
const ctBytes = (envelope) => unb64uStrict(parsed(envelope).ct);

async function opensNot(promise) {
    const err = await promise.then(() => null, e => e);
    expect(err).toBeInstanceOf(KeyBackupError);
    expect(err.message).toBe('The key backup could not be opened');
    expect(err.code).toBe('key-backup-unopenable');
}
const kdfNotRun = async (fn) => { realArgon2.mockClear(); await fn(); expect(realArgon2).not.toHaveBeenCalled(); };

// One code backup shared by the tamper tests (each makes a modified copy).
const CODE = generateRecoveryCode();
const ACCOUNT = account();
const ENVELOPE = await encryptBackup({ plaintextObject: { sections: [ACCOUNT] }, secret: CODE.formatted, secretKind: 'code', argon2: realArgon2 });
const open = (envelope, secret = CODE.normalised, extra = {}) => decryptBackup({ envelope, secret, argon2: realArgon2, ...extra });

describe('recovery codes', () => {
    it('are 28 symbols from the 30-symbol alphabet, 7 groups of 4, about 137 bits', () => {
        expect(CODE_ALPHABET).toHaveLength(30);
        expect(CODE_ALPHABET).not.toMatch(/[01ILOU]/);
        expect(CODE_LENGTH).toBe(28);
        expect(CODE_BITS).toBeGreaterThan(137);
        const seen = new Set(), counts = Object.fromEntries([...CODE_ALPHABET].map(c => [c, 0]));
        for (let i = 0; i < 2000; i++) {
            const { formatted, normalised } = generateRecoveryCode();
            expect(formatted).toMatch(/^[2-9A-HJKMNP-TV-Z]{4}(-[2-9A-HJKMNP-TV-Z]{4}){6}$/);
            expect(normalised).toBe(formatted.replace(/-/g, ''));
            expect(normaliseCode(formatted)).toBe(normalised);
            seen.add(normalised);
            for (const c of normalised) counts[c]++;
        }
        expect(seen.size).toBe(2000);
        // 56000 symbols, about 1867 each if uniform; a biased or short alphabet falls far outside.
        for (const n of Object.values(counts)) {
            expect(n).toBeGreaterThan(1600);
            expect(n).toBeLessThan(2150);
        }
    });

    it('normalise typed forms: case, spaces, hyphens, full-width (NFKC)', () => {
        const { formatted, normalised } = CODE;
        expect(normaliseCode(formatted.toLowerCase())).toBe(normalised);
        expect(normaliseCode(' ' + formatted.replace(/-/g, '  ') + '\n')).toBe(normalised);
        expect(normaliseCode(formatted.replace(/-/g, '\u2013'))).toBe(normalised);
        const fullWidth = [...formatted].map(c => String.fromCodePoint(c.codePointAt(0) + 0xfee0)).join('');
        expect(fullWidth).not.toContain(formatted.slice(0, 4));
        expect(normaliseCode(fullWidth)).toBe(normalised);
        expect(formatCode(normalised)).toBe(formatted);
    });

    it('refuse lookalikes, wrong lengths and non-strings', () => {
        const n = CODE.normalised;
        for (const bad of ['O', '0', 'I', '1', 'L', 'U']) expect(normaliseCode(bad + n.slice(1))).toBeNull();
        expect(normaliseCode(n.slice(1))).toBeNull();
        expect(normaliseCode(n + '2')).toBeNull();
        expect(normaliseCode(null)).toBeNull();
        expect(normaliseCode('x'.repeat(10000))).toBeNull();
    });
});

describe('key backup round trip', () => {
    it('opens with the code in any typed form and returns the sections without padding', async () => {
        const h = parsed(ENVELOPE);
        expect(Object.keys(h)).toEqual(['@type', 'v', 'hdr', 'ct']);
        expect(JSON.parse(hdrText(ENVELOPE))).toMatchObject({ v: 2, kdf: { alg: 'argon2id', m: 65536, t: 3, p: 1 }, aead: 'A256GCM', secret: 'code' });
        expect(ENVELOPE).not.toContain(WEBID);
        expect(hdrText(ENVELOPE)).not.toMatch(/alice|webId|time/i);
        const out = await open(ENVELOPE, CODE.formatted.toLowerCase(), { expectWebId: WEBID });
        expect(out).toEqual({ v: 2, sections: [ACCOUNT] });
        expect(accountSection(out).keys).toEqual(ACCOUNT.keys);
        expect(realArgon2).toHaveBeenLastCalledWith(expect.any(Uint8Array), expect.any(Uint8Array), { m: 65536, t: 3, p: 1, dkLen: 32 });
    });

    it('passphrases use t=4, NFKC-equivalent passphrases open, and t=3 is refused for them', async () => {
        const composed = 'caf\u00e9 \uff52\uff49\uff56\uff45\uff52 \u2460';     // é, full-width "river", circled 1
        const decomposed = 'cafe\u0301 river 1';
        const envelope = await encryptBackup({ plaintextObject: { sections: [ACCOUNT] }, secret: composed, secretKind: 'passphrase', argon2: realArgon2 });
        expect(JSON.parse(hdrText(envelope))).toMatchObject({ kdf: { m: 65536, t: 4 }, secret: 'passphrase' });
        expect((await open(envelope, decomposed)).sections).toEqual([ACCOUNT]);
        await opensNot(open(envelope, 'cafe river 1'));
        await expect(encryptBackup({ plaintextObject: { sections: [ACCOUNT] }, secret: 'pw', secretKind: 'passphrase', params: { m: 65536, t: 3, p: 1 }, argon2: realArgon2 }))
            .rejects.toThrow(RangeError);
        await expect(encryptBackup({ plaintextObject: { sections: [ACCOUNT] }, secret: '', secretKind: 'passphrase', argon2: realArgon2 })).rejects.toThrow(TypeError);
    });

    it('a derived key re-encrypts without the code, with a fresh IV each time', async () => {
        const code = generateRecoveryCode();
        const derived = await deriveBackupKey({ secret: code.normalised, secretKind: 'code', argon2: realArgon2 });
        realArgon2.mockClear();
        const a = await encryptBackup({ plaintextObject: { sections: [ACCOUNT] }, derived });
        const b = await encryptBackup({ plaintextObject: { sections: [account({ epoch: 4 })] }, derived });
        expect(realArgon2).not.toHaveBeenCalled();
        expect(JSON.parse(hdrText(a)).iv).not.toBe(JSON.parse(hdrText(b)).iv);
        expect(JSON.parse(hdrText(a)).kdf.salt).toBe(JSON.parse(hdrText(b)).kdf.salt);
        expect(accountSection(await open(b, code.formatted)).epoch).toBe(4);
        expect(accountSection(await open(a, code.formatted)).epoch).toBe(3);
    });

    it('encrypt refuses sections it could not read back', async () => {
        const bad = [
            [], [{ type: 'other' }], [ACCOUNT, account()], [{ ...ACCOUNT, extra: 1 }],
            [{ ...ACCOUNT, webId: 'not a url' }], [{ ...ACCOUNT, keys: { ...ACCOUNT.keys, ed25519_seed: rand(31) } }],
            [{ ...ACCOUNT, pubs: { ...ACCOUNT.pubs, xwing: rand(32) } }], [account({ peers: { a: { x25519: rand(32) } } })],
        ];
        for (const sections of bad) {
            await expect(encryptBackup({ plaintextObject: { sections }, secret: CODE.normalised, argon2: realArgon2 })).rejects.toThrow(TypeError);
        }
        await expect(encryptBackup({ plaintextObject: { sections: [ACCOUNT] }, secret: CODE.normalised })).rejects.toThrow(TypeError);
        await expect(encryptBackup({ plaintextObject: { sections: [ACCOUNT] }, secret: 'not a code', argon2: realArgon2 })).rejects.toThrow(TypeError);
    });
});

describe('padding buckets', () => {
    it('pads to 16 KiB, then 64 KiB, and refuses contents past the largest bucket', async () => {
        expect(BUCKETS).toEqual([16384, 65536, 262144, 1048576]);
        expect(ctBytes(ENVELOPE).length).toBe(16384 + 16);
        const small = [account({ peers: peers(1) })], medium = [account({ peers: peers(20) })];
        expect(bucketFor(small)).toBe(16384);
        expect(bucketFor(medium)).toBe(65536);
        const derived = await deriveBackupKey({ secret: CODE.normalised, secretKind: 'code', argon2: realArgon2 });
        const a = await encryptBackup({ plaintextObject: { sections: small }, derived: { ...derived, key: derived.key.slice() } });
        const b = await encryptBackup({ plaintextObject: { sections: medium }, derived: { ...derived, key: derived.key.slice() } });
        expect(ctBytes(a).length).toBe(16384 + 16);
        expect(ctBytes(b).length).toBe(65536 + 16);
        expect(accountSection(await open(b)).peers).toEqual(medium[0].peers);
        await expect(encryptBackup({ plaintextObject: { sections: [account({ peers: peers(2000) })] }, derived }))
            .rejects.toThrow(RangeError);
    });
});

describe('opening fails the same way for every fault', () => {
    it('wrong code and wrong kind of secret', async () => {
        await opensNot(open(ENVELOPE, generateRecoveryCode().normalised));
        await opensNot(open(ENVELOPE, 'correct horse battery staple'));
        await opensNot(open(ENVELOPE, ''));
    });

    it('a header with lowered memory is refused before the KDF runs', async () => {
        const lowered = hdrText(ENVELOPE).replace('"m":65536', '"m":32768');
        await kdfNotRun(() => opensNot(open(withHdr(ENVELOPE, lowered))));
        await kdfNotRun(() => opensNot(open(withHdr(ENVELOPE, hdrText(ENVELOPE).replace('"t":3', '"t":2')))));
        await kdfNotRun(() => opensNot(open(withHdr(ENVELOPE, hdrText(ENVELOPE).replace('"p":1', '"p":2')))));
        // A code header relabelled as a passphrase needs t>=4.
        await kdfNotRun(() => opensNot(open(withHdr(ENVELOPE, hdrText(ENVELOPE).replace('"secret":"code"', '"secret":"passphrase"')))));
    });

    it('a header changed to other valid parameters fails authentication (AAD is the header bytes)', async () => {
        const raised = hdrText(ENVELOPE).replace('"t":3', '"t":5');
        expect(parseHeader(enc.encode(raised)).t).toBe(5);
        await opensNot(open(withHdr(ENVELOPE, raised)));
        const otherIv = JSON.stringify({ ...JSON.parse(hdrText(ENVELOPE)), iv: rand(12) });
        await opensNot(open(withHdr(ENVELOPE, otherIv)));
    });

    it('a flipped ciphertext or tag byte', async () => {
        for (const at of [0, 8000, 16384 + 15]) {
            const ct = ctBytes(ENVELOPE);
            ct[at] ^= 0x01;
            await opensNot(open(withEnv(ENVELOPE, { ct: b64u(ct) })));
        }
    });

    it('truncation of the ciphertext, the tag or the file', async () => {
        const ct = ctBytes(ENVELOPE);
        await kdfNotRun(async () => {
            await opensNot(open(withEnv(ENVELOPE, { ct: b64u(ct.subarray(0, ct.length - 1)) })));
            await opensNot(open(withEnv(ENVELOPE, { ct: b64u(ct.subarray(0, 16384)) })));
            await opensNot(open(withEnv(ENVELOPE, { ct: b64u(ct.subarray(16)) })));
            await opensNot(open(ENVELOPE.slice(0, ENVELOPE.length - 2)));
            await opensNot(open(ENVELOPE.slice(0, 100)));
            await opensNot(open(''));
        });
    });

    it('unknown, missing or mistyped envelope fields', async () => {
        await kdfNotRun(async () => {
            await opensNot(open(withEnv(ENVELOPE, { extra: 1 })));
            await opensNot(open(withEnv(ENVELOPE, { webId: WEBID })));
            const { ct, ...noCt } = parsed(ENVELOPE);
            await opensNot(open(JSON.stringify(noCt)));
            await opensNot(open(withEnv(ENVELOPE, { v: '2' })));
            await opensNot(open(withEnv(ENVELOPE, { v: 1 })));
            await opensNot(open(withEnv(ENVELOPE, { '@type': 'ProxionBackup' })));
            await opensNot(open(withEnv(ENVELOPE, { hdr: 5 })));
            await opensNot(open(JSON.stringify([parsed(ENVELOPE)])));
            await opensNot(open(parsed(ENVELOPE)));       // an object, not the file text
        });
    });

    it('unknown, missing, mistyped or non-canonical header fields', async () => {
        const h = JSON.parse(hdrText(ENVELOPE));
        const bad = [
            JSON.stringify({ ...h, webId: WEBID }),
            JSON.stringify({ ...h, kdf: { ...h.kdf, version: 19 } }),
            JSON.stringify({ ...h, kdf: { ...h.kdf, m: '65536' } }),
            JSON.stringify({ ...h, kdf: { ...h.kdf, m: 65536.5 } }),
            JSON.stringify({ ...h, kdf: { ...h.kdf, alg: 'argon2i' } }),
            JSON.stringify({ ...h, aead: 'A128GCM' }),
            JSON.stringify({ ...h, secret: 'pin' }),
            JSON.stringify({ ...h, v: 3 }),
            JSON.stringify({ ...h, iv: rand(16) }),
            JSON.stringify({ ...h, kdf: { ...h.kdf, salt: rand(8) } }),
            JSON.stringify({ ...h, iv: h.iv + '=' }),                       // padded base64url
            JSON.stringify({ ...h, kdf: { ...h.kdf, salt: trailingBits(h.kdf.salt) } }), // nonzero trailing bits
            JSON.stringify({ ...h, iv: h.iv.replace(/./, '+') }),             // base64, not base64url
            JSON.stringify(h, null, 1),                                       // whitespace
            JSON.stringify({ kdf: h.kdf, v: 2, aead: h.aead, iv: h.iv, secret: h.secret }), // reordered
            hdrText(ENVELOPE).replace('{"v":2', '{"v":2,"v":2'),              // duplicate key
            (() => { const { iv, ...rest } = h; return JSON.stringify(rest); })(),
        ];
        await kdfNotRun(async () => { for (const text of bad) await opensNot(open(withHdr(ENVELOPE, text))); });
        expect(() => parseHeader(enc.encode(hdrText(ENVELOPE)))).not.toThrow();
    });

    it('oversized fields', async () => {
        const h = JSON.parse(hdrText(ENVELOPE));
        await kdfNotRun(async () => {
            await opensNot(open(withHdr(ENVELOPE, JSON.stringify({ ...h, kdf: { ...h.kdf, m: 4 * 1024 * 1024 } }))));
            await opensNot(open(withHdr(ENVELOPE, JSON.stringify({ ...h, kdf: { ...h.kdf, t: 1000 } }))));
            await opensNot(open(withHdr(ENVELOPE, hdrText(ENVELOPE) + ' '.repeat(600))));
            await opensNot(open(withEnv(ENVELOPE, { ct: rand(16384 + 17) })));
            await opensNot(open(withEnv(ENVELOPE, { ct: rand(2 * 1024 * 1024 + 16) })));
            await opensNot(open(withEnv(ENVELOPE, { pad: 'x'.repeat(3 * 1024 * 1024) })));
        });
        expect(() => parseEnvelope(ENVELOPE)).not.toThrow();
    });

    it('authenticated plaintext that is not a v2 backup', async () => {
        // Encrypt by hand with the right key so only the plaintext checks can refuse it.
        const derived = await deriveBackupKey({ secret: CODE.normalised, secretKind: 'code', argon2: realArgon2 });
        const seal = async (plain) => {
            const iv = crypto.getRandomValues(new Uint8Array(12));
            const hdr = enc.encode(JSON.stringify({ v: 2, kdf: { alg: 'argon2id', m: 65536, t: 3, p: 1, salt: b64u(derived.kdf.salt) }, aead: 'A256GCM', iv: b64u(iv), secret: 'code' }));
            const key = await crypto.subtle.importKey('raw', derived.key, 'AES-GCM', false, ['encrypt']);
            const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: hdr }, key, plain));
            return JSON.stringify({ '@type': 'ProxionKeyBackup', v: 2, hdr: b64u(hdr), ct: b64u(ct) });
        };
        const padTo = (obj, size) => {
            const bare = JSON.stringify({ ...obj, pad: '' });
            return enc.encode(JSON.stringify({ ...obj, pad: '0'.repeat(size - enc.encode(bare).length) }));
        };
        const good = padTo({ v: 2, sections: [ACCOUNT] }, 16384);
        expect((await open(await seal(good))).sections).toEqual([ACCOUNT]);
        const bad = [
            padTo({ v: 3, sections: [ACCOUNT] }, 16384),
            padTo({ v: 2, sections: [{ type: 'other' }] }, 16384),
            padTo({ v: 2, sections: [{ ...ACCOUNT, epoch: -1 }] }, 16384),
            padTo({ v: 2, sections: [ACCOUNT], extra: true }, 16384),
            enc.encode(JSON.stringify({ v: 2, sections: [ACCOUNT], pad: 'x'.repeat(16384 - enc.encode(JSON.stringify({ v: 2, sections: [ACCOUNT], pad: '' })).length) })),
            new Uint8Array(16384),
        ];
        for (const plain of bad) await opensNot(open(await seal(plain)));
        // Not a bucket size: refused before decryption, since the ciphertext length gives it away.
        await opensNot(open(await seal(enc.encode(JSON.stringify({ v: 2, sections: [ACCOUNT], pad: '' })))));
    });

    it('every failure carries the same error and message', async () => {
        const errors = await Promise.all([
            open(ENVELOPE, generateRecoveryCode().normalised), open(ENVELOPE.slice(1)),
            open(withEnv(ENVELOPE, { extra: 1 })), open(withHdr(ENVELOPE, hdrText(ENVELOPE).replace('"m":65536', '"m":8'))),
        ].map(p => p.then(() => null, e => e)));
        expect(new Set(errors.map(e => `${e.name}:${e.message}:${e.code}`)).size).toBe(1);
    });
});

describe('account binding', () => {
    it('a backup of another account opens only without expectWebId, and says so', async () => {
        const err = await open(ENVELOPE, CODE.normalised, { expectWebId: 'https://mallory.example/profile/card#me' }).catch(e => e);
        expect(err).toBeInstanceOf(KeyBackupAccountMismatchError);
        expect(err).not.toBeInstanceOf(KeyBackupError);
        expect(accountSection(await open(ENVELOPE, CODE.normalised, { expectWebId: WEBID })).webId).toBe(WEBID);
        expect(accountSection(await open(ENVELOPE)).webId).toBe(WEBID);
        // A wrong code still gives the uniform error, never the mismatch.
        await opensNot(open(ENVELOPE, generateRecoveryCode().normalised, { expectWebId: 'https://mallory.example/profile/card#me' }));
    });

    it('uses the documented HKDF label', () => {
        expect(KEY_BACKUP_INFO).toBe('proxion-key-backup-v2');
    });
});

// Shared with the Python side (proxion-messenger-core/tests/test_key_backup_v2.py).
// Made by scripts/gen-key-backup-fixtures.mjs, except python-code.json, which
// the Python module wrote: opening it here checks the other direction.
describe('shared fixtures', () => {
    const dir = new URL('../proxion-messenger-core/tests/fixtures/key-backup-v2/', import.meta.url);
    const load = (name) => JSON.parse(readFileSync(fileURLToPath(new URL(name, dir)), 'utf8'));

    for (const name of ['code.json', 'passphrase.json', 'peers-64k.json', 'python-code.json', 'retired.json']) {
        it(`${name} opens with every form of its secret`, async () => {
            const fx = load(name);
            expect(ctBytes(fx.envelope).length).toBe(fx.bucket + 16);
            for (const secret of [fx.secret, ...fx.alt_secrets]) {
                expect(await open(fx.envelope, secret)).toEqual(fx.plaintext);
            }
        });
    }

    it('retired-invalid.json: a malformed browser-retired-xwing section is refused like any bad plaintext', async () => {
        const cases = load('retired-invalid.json');
        expect(cases.length).toBe(6);
        for (const c of cases) await opensNot(open(c.envelope, c.secret));
    });

    it('invalid.json cases fail alike, and only those that need the secret run the KDF', async () => {
        const cases = load('invalid.json');
        expect(cases.length).toBeGreaterThanOrEqual(4);
        for (const c of cases) {
            realArgon2.mockClear();
            await opensNot(open(c.envelope, c.secret));
            expect(realArgon2.mock.calls.length > 0, c.name).toBe(c.kdf_runs);
        }
    });
});
