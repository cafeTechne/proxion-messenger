// apk-update.js: opt-in update check for a future sideloaded Android APK.
//
// Dormant everywhere except the Android Tauri shell (window.__TAURI__ present
// and navigator.userAgent contains "Android"). Runs only when the user clicks
// "Check for updates"; never makes background or automatic network requests.

export const DEFAULT_REPO = 'cafeTechne/proxion-messenger';
export const MAX_RELEASE_BYTES = 1024 * 1024; // 1 MiB
export const MAX_SHA256SUMS_BYTES = 64 * 1024; // 64 KiB
const DEFAULT_TIMEOUT_MS = 10000;

const SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SUM_LINE_RE = /^([0-9a-fA-F]{64})  ([^\r\n]+)$/;
const HEX64_RE = /^[0-9a-fA-F]{64}$/;

export function isAndroidShell(win = globalThis.window, nav = win?.navigator ?? globalThis.navigator) {
    return Boolean(win && win.__TAURI__ && typeof nav?.userAgent === 'string' && nav.userAgent.includes('Android'));
}

function parseVersion(input) {
    if (typeof input !== 'string' || input.length === 0 || input.length > 256) return null;
    const match = SEMVER_RE.exec(input);
    if (!match) return null;
    const major = Number(match[1]);
    const minor = Number(match[2]);
    const patch = Number(match[3]);
    if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
    const preRaw = match[4] || '';
    const prerelease = [];
    if (preRaw) {
        for (const part of preRaw.split('.')) {
            if (/^\d+$/.test(part)) {
                if (part.length > 1 && part.startsWith('0')) return null;
                const num = Number(part);
                if (!Number.isSafeInteger(num)) return null;
                prerelease.push({ numeric: true, num, raw: part });
            } else {
                prerelease.push({ numeric: false, raw: part });
            }
        }
    }
    const normalized = `${major}.${minor}.${patch}${preRaw ? `-${preRaw}` : ''}`;
    return { major, minor, patch, prerelease, normalized };
}

// Compare two semver tags (e.g. "v1.2.3", "1.2.3-rc.1").
// Returns -1 if a < b, 0 if equal, 1 if a > b, or null if either input is invalid.
// Prereleases sort before their release; invalid inputs return null (never > 0).
export function compareVersions(a, b) {
    const pa = parseVersion(a);
    const pb = parseVersion(b);
    if (!pa || !pb) return null;
    if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
    if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
    if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
    const aPre = pa.prerelease;
    const bPre = pb.prerelease;
    if (aPre.length === 0 && bPre.length === 0) return 0;
    if (aPre.length > 0 && bPre.length === 0) return -1;
    if (aPre.length === 0 && bPre.length > 0) return 1;
    const len = Math.min(aPre.length, bPre.length);
    for (let i = 0; i < len; i++) {
        const ai = aPre[i];
        const bi = bPre[i];
        if (ai.numeric && bi.numeric) {
            if (ai.num !== bi.num) return ai.num < bi.num ? -1 : 1;
        } else if (ai.numeric !== bi.numeric) {
            return ai.numeric ? -1 : 1;
        } else if (ai.raw !== bi.raw) {
            return ai.raw < bi.raw ? -1 : 1;
        }
    }
    if (aPre.length !== bPre.length) return aPre.length < bPre.length ? -1 : 1;
    return 0;
}

function isSafeFilename(name) {
    if (typeof name !== 'string' || !name) return false;
    if (name !== name.trim()) return false;
    if (name === '.' || name === '..' || name.startsWith('*')) return false;
    for (let i = 0; i < name.length; i++) {
        const code = name.charCodeAt(i);
        if (code < 0x20 || code === 0x7f || name[i] === '/' || name[i] === '\\') return false;
    }
    return true;
}

// Parse GNU sha256sum output ("<64 hex>  <filename>" lines, as uploaded by
// .github/workflows/release.yml). Rejects oversized input, malformed lines,
// and duplicate filenames by returning null.
export function parseSha256Sums(text) {
    if (typeof text !== 'string' || text.length === 0) return null;
    if (text.length > MAX_SHA256SUMS_BYTES) return null;
    if (new TextEncoder().encode(text).byteLength > MAX_SHA256SUMS_BYTES) return null;
    const body = text.endsWith('\r\n') ? text.slice(0, -2)
        : text.endsWith('\n') ? text.slice(0, -1) : text;
    if (!body) return null;
    const sums = new Map();
    for (const line of body.split(/\r?\n/)) {
        const match = SUM_LINE_RE.exec(line);
        if (!match) return null;
        const digest = match[1].toLowerCase();
        const filename = match[2];
        if (!isSafeFilename(filename) || sums.has(filename)) return null;
        sums.set(filename, digest);
    }
    return sums.size > 0 ? sums : null;
}

function isSafeHttpsUrl(value) {
    if (typeof value !== 'string' || !value) return false;
    try {
        const parsed = new URL(value);
        return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
    } catch {
        return false;
    }
}

// A download link from this repository's own GitHub releases, so a changed
// API response cannot point the check at another host or repository.
function isRepoAssetUrl(value, repo) {
    if (!isSafeHttpsUrl(value)) return false;
    if (!repo) return true;
    try {
        const parsed = new URL(value);
        return parsed.hostname === 'github.com' && parsed.pathname.startsWith(`/${repo}/releases/download/`);
    } catch {
        return false;
    }
}

function isGitHubNotesUrl(value) {
    if (!isSafeHttpsUrl(value)) return false;
    try {
        const parsed = new URL(value);
        return parsed.hostname === 'github.com';
    } catch {
        return false;
    }
}

function normalizeAbi(abi) {
    if (typeof abi !== 'string') return null;
    const clean = abi.trim().toLowerCase();
    if (!clean) return null;
    if (clean === 'arm64-v8a' || clean === 'arm64_v8a' || clean === 'arm64' || clean === 'aarch64') return 'arm64-v8a';
    if (clean === 'armeabi-v7a' || clean === 'armeabi_v7a' || clean === 'armv7a' || clean === 'armv7' || clean === 'armeabi') return 'armeabi-v7a';
    if (clean === 'x86_64' || clean === 'x86-64' || clean === 'amd64' || clean === 'x64') return 'x86_64';
    if (clean === 'x86' || clean === 'i686') return 'x86';
    if (clean === 'universal') return 'universal';
    return clean;
}

function classifyApkAbi(name) {
    const stem = name.slice(0, -4).toLowerCase();
    const has = (pattern) => new RegExp(`(?:^|[-_.])${pattern}(?:$|[-_.])`).test(stem);
    if (has('universal')) return 'universal';
    if (has('arm64[-_.]v8a') || has('arm64') || has('aarch64')) return 'arm64-v8a';
    if (has('armeabi[-_.]v7a') || has('armv7a?') || has('armeabi')) return 'armeabi-v7a';
    if (has('x86[-_.]64') || has('amd64') || has('x64')) return 'x86_64';
    if (has('x86') || has('i686')) return 'x86';
    return 'generic';
}

// Pick the best matching .apk asset from a GitHub releases/latest payload.
// Prefers an exact ABI match, then a universal APK, then a generic (untagged)
// APK. Never selects an APK built for a different ABI.
export function pickApkAsset(release, abi, repo) {
    if (!release || typeof release !== 'object' || !Array.isArray(release.assets)) return null;
    const apks = release.assets.filter((asset) => (
        asset && typeof asset === 'object'
        && isSafeFilename(asset.name)
        && asset.name.toLowerCase().endsWith('.apk')
        && isRepoAssetUrl(asset.browser_download_url, repo)
    ));
    if (apks.length === 0) return null;
    const tagged = apks.map((asset) => ({ asset, kind: classifyApkAbi(asset.name) }));
    const want = normalizeAbi(abi);
    if (want) {
        const exact = tagged.find((item) => item.kind === want);
        if (exact) return exact.asset;
    }
    const universal = tagged.find((item) => item.kind === 'universal');
    if (universal) return universal.asset;
    const generic = tagged.find((item) => item.kind === 'generic');
    if (generic) return generic.asset;
    if (!want && tagged.length === 1) return tagged[0].asset;
    return null;
}

function boundedSignal(signal, timeoutMs) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    const onAbort = () => ctl.abort();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    if (signal?.aborted) ctl.abort();
    return {
        signal: ctl.signal,
        done: () => {
            clearTimeout(timer);
            signal?.removeEventListener?.('abort', onAbort);
        },
    };
}

async function readBoundedBytes(response, maxBytes) {
    if (!response || !response.ok) throw new Error('http_error');
    const cl = response.headers?.get?.('content-length');
    if (cl !== null && cl !== undefined && cl !== '') {
        const declared = Number(cl);
        if (Number.isFinite(declared) && declared > maxBytes) {
            try { await response.body?.cancel?.(); } catch { /* ignore cancel error */ }
            throw new Error('response_too_large');
        }
    }
    if (response.body?.getReader) {
        const reader = response.body.getReader();
        const chunks = [];
        let total = 0;
        try {
            while (true) {
                const step = await reader.read();
                if (step.done) break;
                const chunk = step.value instanceof Uint8Array ? step.value : new Uint8Array(step.value);
                total += chunk.byteLength;
                if (total > maxBytes) {
                    await reader.cancel();
                    throw new Error('response_too_large');
                }
                chunks.push(chunk);
            }
        } finally {
            reader.releaseLock();
        }
        const out = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            out.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return out;
    }
    if (typeof response.arrayBuffer === 'function') {
        const buf = new Uint8Array(await response.arrayBuffer());
        if (buf.byteLength > maxBytes) throw new Error('response_too_large');
        return buf;
    }
    if (typeof response.text === 'function') {
        const encoded = new TextEncoder().encode(await response.text());
        if (encoded.byteLength > maxBytes) throw new Error('response_too_large');
        return encoded;
    }
    throw new Error('invalid_response');
}

// Check GitHub releases/latest for a newer stable APK and its SHA-256 digest
// from SHA256SUMS.txt. Never throws; any failure returns { update: false, error }.
export async function checkForApkUpdate({
    fetch: fetchFn = globalThis.fetch,
    currentVersion,
    repo = DEFAULT_REPO,
    abi,
    signal,
    timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
    if (typeof fetchFn !== 'function') return { update: false, error: 'fetch_unavailable' };
    if (typeof repo !== 'string' || !REPO_RE.test(repo) || repo.includes('..')) {
        return { update: false, error: 'invalid_repo' };
    }
    if (!parseVersion(currentVersion)) return { update: false, error: 'invalid_version' };

    const bounded = boundedSignal(signal, timeoutMs);
    try {
        const releaseUrl = `https://api.github.com/repos/${repo}/releases/latest`;
        const releaseRes = await fetchFn(releaseUrl, {
            method: 'GET',
            headers: { Accept: 'application/vnd.github+json' },
            cache: 'no-store',
            credentials: 'omit',
            signal: bounded.signal,
        });
        const releaseBytes = await readBoundedBytes(releaseRes, MAX_RELEASE_BYTES);
        const release = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(releaseBytes));
        if (!release || typeof release !== 'object' || Array.isArray(release)) {
            return { update: false, error: 'invalid_release' };
        }
        if (release.draft === true || release.prerelease === true) {
            return { update: false };
        }
        const latest = parseVersion(release.tag_name);
        if (!latest) return { update: false, error: 'invalid_release_version' };
        if (latest.prerelease.length > 0) return { update: false };

        const cmp = compareVersions(release.tag_name, currentVersion);
        if (cmp === null) return { update: false, error: 'invalid_version' };
        if (cmp <= 0) return { update: false };

        const apk = pickApkAsset(release, abi, repo);
        if (!apk) return { update: false };

        const sumsAsset = Array.isArray(release.assets)
            ? release.assets.find((asset) => (
                asset && typeof asset === 'object'
                && asset.name === 'SHA256SUMS.txt'
                && isRepoAssetUrl(asset.browser_download_url, repo)
            ))
            : null;
        if (!sumsAsset) return { update: false, error: 'missing_checksums' };

        const sumsRes = await fetchFn(sumsAsset.browser_download_url, {
            method: 'GET',
            cache: 'no-store',
            credentials: 'omit',
            signal: bounded.signal,
        });
        const sumsBytes = await readBoundedBytes(sumsRes, MAX_SHA256SUMS_BYTES);
        const sumsText = new TextDecoder('utf-8', { fatal: true }).decode(sumsBytes);
        const sums = parseSha256Sums(sumsText);
        if (!sums) return { update: false, error: 'invalid_checksums' };

        const sha256 = sums.get(apk.name);
        if (!sha256) return { update: false, error: 'missing_apk_checksum' };

        const notesUrl = isGitHubNotesUrl(release.html_url)
            ? release.html_url
            : `https://github.com/${repo}/releases/tag/${encodeURIComponent(release.tag_name)}`;

        return {
            update: true,
            version: latest.normalized,
            apkUrl: apk.browser_download_url,
            sha256,
            notesUrl,
        };
    } catch (err) {
        return { update: false, error: err?.message || 'check_failed' };
    } finally {
        bounded.done();
    }
}

function hexToBytes(hex) {
    if (typeof hex !== 'string' || !HEX64_RE.test(hex)) return null;
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
        out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
}

function toUint8Array(bytes) {
    if (bytes instanceof Uint8Array) return bytes;
    if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
    if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return null;
}

// Verify SHA-256 digest of APK bytes against an expected 64-char hex string
// using crypto.subtle and a constant-time-style byte comparison.
export async function verifyApkDigest(bytes, expectedHex, { subtle = globalThis.crypto?.subtle } = {}) {
    const view = toUint8Array(bytes);
    const expected = hexToBytes(expectedHex);
    if (!view || !expected || !subtle || typeof subtle.digest !== 'function') return false;
    try {
        const actual = new Uint8Array(await subtle.digest('SHA-256', view));
        if (actual.length !== expected.length) return false;
        let diff = 0;
        for (let i = 0; i < actual.length; i++) diff |= actual[i] ^ expected[i];
        return diff === 0;
    } catch {
        return false;
    }
}

function inferAndroidAbi(userAgent) {
    if (typeof userAgent !== 'string') return undefined;
    const ua = userAgent.toLowerCase();
    if (ua.includes('arm64') || ua.includes('aarch64')) return 'arm64-v8a';
    if (ua.includes('x86_64') || ua.includes('amd64')) return 'x86_64';
    if (ua.includes('armeabi') || ua.includes('armv7')) return 'armeabi-v7a';
    if (ua.includes('i686') || /\bx86\b/.test(ua)) return 'x86';
    return undefined;
}

async function resolveCurrentVersion({ win, doc, currentVersion }) {
    if (typeof currentVersion === 'function') {
        try { return await currentVersion(); } catch { return null; }
    }
    if (typeof currentVersion === 'string' && currentVersion) return currentVersion;
    if (typeof win?.__TAURI__?.app?.getVersion === 'function') {
        try { return await win.__TAURI__.app.getVersion(); } catch { /* fall through */ }
    }
    const label = doc?.getElementById('settings-app-version')?.textContent?.trim();
    return label || null;
}

// Wire the opt-in Android APK update row in Settings > About.
// Dormant on every non-Android-Tauri platform: keeps the row hidden and makes
// no listeners or network calls.
export function setupApkUpdate({
    doc = globalThis.document,
    win = globalThis.window,
    nav = win?.navigator ?? globalThis.navigator,
    t = (key) => key,
    fetch: fetchFn = globalThis.fetch,
    currentVersion,
    repo = DEFAULT_REPO,
    abi,
    check = checkForApkUpdate,
} = {}) {
    const row = doc?.getElementById('settings-apk-update-row');
    if (!isAndroidShell(win, nav)) {
        if (row) row.hidden = true;
        return { active: false };
    }
    const btn = doc?.getElementById('settings-apk-update-btn');
    const status = doc?.getElementById('settings-apk-update-status');
    if (!row || !btn || !status) return { active: false };

    row.hidden = false;
    let checking = false;

    function makeReleaseLink(href, label) {
        const link = doc.createElement('a');
        link.className = 'link';
        link.href = href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = label;
        link.addEventListener?.('click', (e) => {
            if (typeof win?.__TAURI__?.shell?.open === 'function') {
                e?.preventDefault?.();
                Promise.resolve(win.__TAURI__.shell.open(href)).catch(() => {
                    win?.open?.(href, '_blank', 'noopener');
                });
            }
        });
        return link;
    }

    async function checkNow() {
        if (checking) return null;
        checking = true;
        btn.disabled = true;
        status.replaceChildren?.();
        status.textContent = t('update.checking');
        status.hidden = false;
        try {
            const version = await resolveCurrentVersion({ win, doc, currentVersion });
            const targetAbi = typeof abi === 'function' ? abi() : (abi ?? inferAndroidAbi(nav?.userAgent));
            const result = await check({ fetch: fetchFn, currentVersion: version, repo, abi: targetAbi });
            status.replaceChildren?.();
            if (result?.update) {
                status.textContent = '';
                status.appendChild(doc.createTextNode(`${t('update.availableVersion', { version: result.version })} `));
                if (isSafeHttpsUrl(result.notesUrl)) {
                    status.appendChild(makeReleaseLink(result.notesUrl, t('update.viewRelease')));
                }
            } else if (result?.error) {
                status.textContent = '';
                status.appendChild(doc.createTextNode(t('update.checkFailed')));
                if (typeof repo === 'string' && REPO_RE.test(repo) && !repo.includes('..')) {
                    status.appendChild(doc.createTextNode(' '));
                    status.appendChild(makeReleaseLink(`https://github.com/${repo}/releases`, t('update.viewReleases')));
                }
            } else {
                status.textContent = t('update.upToDate');
            }
            status.hidden = false;
            return result;
        } finally {
            checking = false;
            btn.disabled = false;
        }
    }

    btn.addEventListener('click', () => { checkNow(); });
    return { active: true, checkNow };
}
