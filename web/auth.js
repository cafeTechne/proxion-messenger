import solidAuthn from './solid-authn.bundle.js';
import { createAuthContextTracker } from './auth-context.js';
import { detectMode } from './transport.js';
import { isPrivatePodHost } from './ssrf.js';
import { podQueueClear } from './podqueue.js';
import { appStorage } from './sealed-local.js';
import { createSignInStorage, clearSignInRecords } from './signin-storage.js';
import { accountDbName, accountDbReady, setAccountWebIdSource } from './sealed-store.js';
export { accountDbName, accountScopedName } from './sealed-store.js';
const { Session } = solidAuthn;

// A token that cannot be renewed ends the session in memory, and the library
// would forget the sign-in with it. It is kept, so the next reload asks the
// provider again. Signing out still removes it.
let _sessionLapsed = false;
// Tokens stay in memory only, as the library does by default.
const _memory = new Map();
const _memoryStorage = {
    async get(key) { return _memory.get(key); },
    async set(key, value) { _memory.set(key, value); },
    async delete(key) { _memory.delete(key); },
};
export const solidSession = new Session({ restorePreviousSession: true, secureStorage: _memoryStorage, insecureStorage: createSignInStorage({ keep: () => _sessionLapsed }) });
let _cachedStorageRoot = null;

const _ROOT_KEY = 'proxion_storage_root_v2';
// The identity provider the user signed in with, for "sign in again" after the
// session lapses (cleared with the other pod session keys on sign-out).
const _ISSUER_KEY = 'proxion_oidc_issuer';

// An OIDC error from the identity provider (for example access_denied when the
// user cancels consent), so the sign-in screen can say what happened.
let _lastAuthError = null;
if (solidSession.events && typeof solidSession.events.on === 'function') {
    solidSession.events.on('error', (error, description) => {
        _lastAuthError = { error: error || '', description: description || '' };
    });
}
if (solidSession.events && typeof solidSession.events.on === 'function') {
    // Runs after the library's own listener and before it deletes anything.
    solidSession.events.on('sessionExpired', () => {
        _sessionLapsed = true;
        try {
            if (solidSession.info.sessionId) localStorage.setItem('solidClientAuthn:currentSession', solidSession.info.sessionId);
        } catch { /* storage off */ }
    });
}
export function takeAuthError() {
    const e = _lastAuthError;
    _lastAuthError = null;
    return e;
}

// The issuer to sign in again with: the one used last, else the WebID's origin
// (where CSS, NSS and JSS serve their identity provider).
export function reauthIssuer(webId) {
    try {
        const stored = appStorage.getItem(_ISSUER_KEY);
        if (stored) return stored;
    } catch { /* private mode */ }
    try { return webId ? new URL(webId).origin : null; } catch { return null; }
}

// Local browser stores that cache decrypted content (DM plaintext, saved
// messages). Their databases are namespaced per authenticated account so one
// account signed in on a shared device can never read another's rows, and they
// are cleared on logout (see accountDbName + solidLogout).
const _DM_HISTORY_DB = 'proxion-dm-history';
const _DM_HISTORY_STORE = 'messages';
const _SAVED_DB = 'proxion-saved-messages';
const _SAVED_STORE = 'saved';
const _GIF_DB = 'proxion-gif-tray';
const _GIF_STORE = 'favorites';
// Offline send queue (sendqueue.js): the user's unsent messages and edits.
const _SEND_QUEUE_DB = 'proxion-send-queue';
const _SEND_QUEUE_STORE = 'frames';

// Reject an untrustworthy pim:storage claim on a private/loopback host (the SSRF
// host check lives in ssrf.js so it stays dependency-free and shared with pod.js).
const _isPrivateIp = isPrivatePodHost;

// Namespace a browser-store database name to the authenticated account, the same
// binding the persisted storage root uses (the current WebID is the account
// identity). This is the primary defense against cross-account bleed: it works
// even without an explicit logout, since a second account signed in on a shared
// origin opens a different-named database and cannot read the first's rows.
// Falls back to the bare base name when no pod account is signed in (gateway-only
// local rooms), preserving the pre-namespacing name for that case.
//
// The WebID is latched at sign-in and kept until an explicit sign-out: a session
// that expires on its own (a failed token refresh) drops isLoggedIn, and reading
// the live flag would then point the stores at the bare, un-namespaced database,
// where new plaintext would outlive the sign-out purge.
const _authContext = createAuthContextTracker(() => solidSession.info);
let _rootAccount = null;
export function authContext() {
    const next = _authContext.current();
    if (_rootAccount !== next.webId) {
        _cachedStorageRoot = null;
        _rootAccount = next.webId;
    }
    return next;
}
export function boundWebId() { return authContext().webId; }
if (solidSession.events && typeof solidSession.events.on === 'function') {
    for (const event of ['login', 'logout', 'sessionExpired', 'sessionRestore', 'sessionExtended']) {
        solidSession.events.on(event, () => { _authContext.note(event); authContext(); accountDbReady().catch(() => {}); });
    }
}
// The name ends in an HMAC tag of the WebID, not the WebID (sealed-store.js).
setAccountWebIdSource(boundWebId);

// Clear one object store via its own short-lived connection. IndexedDB allows
// concurrent connections to a database, so this clears the rows even while a
// store module holds its own open connection (unlike deleteDatabase, which the
// open connection would block). Best-effort: resolves on any failure.
function _clearStore(dbName, storeName) {
    return new Promise((resolve) => {
        if (typeof indexedDB === 'undefined') { resolve(); return; }
        let req;
        try { req = indexedDB.open(dbName); } catch { resolve(); return; }
        req.onerror = () => resolve();
        req.onblocked = () => resolve();
        req.onsuccess = (e) => {
            const db = e.target.result;
            try {
                if (!db.objectStoreNames.contains(storeName)) { db.close(); resolve(); return; }
                const tx = db.transaction(storeName, 'readwrite');
                tx.objectStore(storeName).clear();
                tx.oncomplete = () => { db.close(); resolve(); };
                tx.onerror = () => { db.close(); resolve(); };
            } catch { try { db.close(); } catch { /* ignore */ } resolve(); }
        };
    });
}

// The library records the session to renew after a reload only when it reports a
// new login. After a refused silent sign-in it leaves a marker behind that makes
// the next sign-in report a restore instead, so nothing would be recorded.
function _recordSession() {
    const { isLoggedIn, sessionId } = solidSession.info;
    if (!isLoggedIn || !sessionId) return;
    try {
        localStorage.setItem('solidClientAuthn:currentSession', sessionId);
        localStorage.removeItem('solidClientAuthn:currentUrl');
    } catch { /* storage off */ }
}

// One per page load: a second call would send a refused sign-in to the
// provider again.
let _redirect = null;
function _handleRedirect() {
    _redirect ||= solidSession.handleIncomingRedirect({
        restorePreviousSession: true,
        url: window.location.href,
    }).then((info) => {
        _recordSession();
        return info;
    }).catch((err) => { _redirect = null; throw err; });
    return _redirect;
}

/**
 * The provider round trip, run before App Lock opens (boot.js). It reads only
 * the sign-in records; the account's stores are named later by initSolidAuth.
 */
export async function resumeSignIn() { await _handleRedirect(); }

export async function initSolidAuth() {
    await _handleRedirect();
    boundWebId();
    // The account's database names are final before any store opens them.
    await accountDbReady().catch(() => {});
    if (window.location.search) {
        history.replaceState(null, '', window.location.pathname);
    }
    return solidSession.info.isLoggedIn ? solidSession.info.webId : null;
}

export async function solidLogin(issuer) {
    try { appStorage.setItem(_ISSUER_KEY, issuer); } catch { /* private mode */ }
    _sessionLapsed = false;
    // The page navigates away next: store what is waiting to be sealed first.
    await appStorage.flush();
    const opts = {
        oidcIssuer: issuer,
        redirectUrl: window.location.origin + window.location.pathname,
        clientName: 'Proxion',
    };
    // Web build (R102): present a hosted Solid-OIDC Client Identifier Document so
    // we have a stable client identity and the redirect returns to this static
    // origin. Gateway/desktop keeps dynamic registration via clientName.
    if (detectMode() === 'web') {
        opts.clientId = new URL('clientid.jsonld', window.location.href).href;
    }
    await solidSession.login(opts);
}

export async function solidLogout() {
    // Resolve the account-bound store databases BEFORE the OIDC logout: once the
    // session is torn down the WebID is gone and accountDbName collapses to the
    // bare base name, so the purge below would miss the signed-in account's rows.
    const dmDb = accountDbName(_DM_HISTORY_DB);
    const savedDb = accountDbName(_SAVED_DB);
    const gifDb = accountDbName(_GIF_DB);
    const sendQueueDb = accountDbName(_SEND_QUEUE_DB);
    _sessionLapsed = false;
    // An unreachable issuer must not hold up the local purge below.
    try {
        await Promise.race([
            solidSession.logout({ logoutType: 'app' }),
            new Promise((r) => setTimeout(r, 1500)),
        ]);
    } catch (e) {
        console.warn('OIDC logout failed:', e);
    }
    _authContext.note('logout');
    _cachedStorageRoot = null;
    // Clear the persisted root too, so the next account signed in on this browser
    // does not inherit the previous account's pod root.
    try { appStorage.removeItem(_ROOT_KEY); } catch { /* ignore */ }
    // Purge the SW cache and the offline send queue so an account switch on a
    // shared device leaks no pod-derived responses or queued message content.
    // Best-effort: never let a failure here block the logout.
    try {
        if (typeof caches !== 'undefined' && caches.keys) {
            const keys = await caches.keys();
            await Promise.all(keys.filter((k) => /^proxion-shell-/.test(k)).map((k) => caches.delete(k)));
        }
    } catch { /* ignore */ }
    try { await podQueueClear(); } catch { /* ignore */ }
    // Belt-and-suspenders over the per-account naming: clear this account's local
    // plaintext stores (decrypted DM history + saved messages) so nothing they
    // cached lingers after logout on a shared device.
    try { await _clearStore(dmDb, _DM_HISTORY_STORE); } catch { /* ignore */ }
    try { await _clearStore(savedDb, _SAVED_STORE); } catch { /* ignore */ }
    // Starred GIFs/memes hold full base64 image payloads from attachments — clear
    // this account's tray too so it can't be read after logout on a shared device.
    try { await _clearStore(gifDb, _GIF_STORE); } catch { /* ignore */ }
    // Unsent messages queued while offline hold plaintext room content.
    try { await _clearStore(sendQueueDb, _SEND_QUEUE_STORE); } catch { /* ignore */ }
    // Clear the per-peer E2E session caches (ratchet state, cached peer keys) and
    // pending encrypted drafts and "verified" badges so a logged-out device does not retain the
    // previous user's cached sessions or trust markers. The non-extractable
    // identity key is intentionally NOT cleared here: it must survive the same
    // user's re-login. (Per-account isolation of the identity key across a switch
    // WITHOUT a logout is a separate change that needs a live multi-account test.)
    try {
        const _e2ePrefixes = ['proxion_e2e_send_job_', 'proxion_e2e_state_', 'proxion_e2e_peer_pub_', 'proxion_e2e_verified_', 'proxion_e2e_key_changed_', 'proxion_verified_',
            'proxion_e2e_react_tokens', 'solidClientAuthenticationUser:'];
        for (let i = appStorage.length - 1; i >= 0; i--) {
            const k = appStorage.key(i);
            if (k && _e2ePrefixes.some((p) => k.startsWith(p))) appStorage.removeItem(k);
        }
    } catch { /* ignore */ }
    clearSignInRecords();
}

// Is `root` safe to trust as THIS WebID's storage root? Require same origin as the
// WebID, so a stale (other-account) or poisoned (foreign-origin) localStorage value
// cannot redirect authenticated pod writes to somewhere else. A legitimately
// cross-origin pim:storage (e.g. Inrupt PodSpaces) is never persisted (see
// discoverStorageRoot) and is re-derived from the WebID card each session instead.
function _rootTrustedFor(root, webId) {
    if (!root || !/^https?:\/\//.test(root) || root.endsWith('/proxion/')) return false;
    try { return new URL(root).origin === new URL(webId).origin; } catch { return false; }
}

// Read the persisted root only when it was stored for THIS exact WebID, not merely
// the same origin: signing in as a second account on a shared origin (without a
// logout) must not inherit the first account's root. The entry is {webId, root};
// a legacy bare-string value (no bound WebID) is treated as untrusted and dropped.
function _readPersistedRoot(webId) {
    let raw;
    try { raw = appStorage.getItem(_ROOT_KEY); } catch { return null; }
    if (!raw) return null;
    let entry = null;
    try { entry = JSON.parse(raw); } catch { /* legacy bare string */ }
    const root = (entry && typeof entry === 'object') ? entry.root : null;
    if (root && entry.webId === webId && _rootTrustedFor(root, webId)) return root;
    try { appStorage.removeItem(_ROOT_KEY); } catch { /* ignore */ }
    return null;
}

// Persist a same-origin root bound to its WebID (see _readPersistedRoot).
function _persistRoot(root, webId) {
    if (!_rootTrustedFor(root, webId)) return;
    try { appStorage.setItem(_ROOT_KEY, JSON.stringify({ webId, root })); } catch { /* ignore */ }
}

// Derive a pod's storage root from its WebID by stripping the profile document
// path (…/alice/profile/card#me → …/alice/). This mirrors the sender-side
// peerPodRootFromWebId so a recipient's OWN root matches the root a peer derives
// from that same WebID; without this an account-based server (WebID under
// /<account>/) would have the two disagree and every cross-account drop would
// miss. Falls back to the origin for a root-hosted WebID (…/profile/card#me).
function _rootFromWebId(webId) {
    try {
        const noFrag = String(webId).split('#')[0];
        const i = noFrag.indexOf('/profile/');
        if (i > 0) return noFrag.slice(0, i + 1);
        return new URL(webId).origin + '/';
    } catch { return null; }
}

export async function discoverStorageRoot() {
    const context = authContext();
    if (!context.authenticated) return null;
    if (_cachedStorageRoot) return _cachedStorageRoot;
    const webId = context.webId;
    const current = () => authContext().epoch === context.epoch;
    if (!webId || !/^https?:\/\//.test(webId)) return null;
    // Same-origin, account-aware fallback for when the profile omits pim:storage.
    const fromWebId = _rootFromWebId(webId);
    // Trust the persisted root only if it is bound to THIS exact WebID.
    const cached = _readPersistedRoot(webId);
    if (cached) {
        _cachedStorageRoot = cached;
        return _cachedStorageRoot;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
        const res = await solidSession.fetch(webId, {
            headers: { Accept: 'text/turtle' },
            signal: controller.signal,
        });
        clearTimeout(timeout);
        if (!res.ok) throw new Error(`WebID fetch failed: ${res.status}`);
        const turtle = await res.text();
        if (!current()) return null;
        const patterns = [
            /pim:storage\s+<([^>]+)>/,
            /<http:\/\/www\.w3\.org\/ns\/pim\/space#storage>\s+<([^>]+)>/,
            /<([^>]+)>\s+a\s+(?:[^;.]*\s)?(?:pim:Storage|<http:\/\/www\.w3\.org\/ns\/pim\/space#Storage>)/
        ];
        let storageRoot = null;
        for (const pattern of patterns) {
            const match = turtle.match(pattern);
            if (match && match[1]) {
                storageRoot = match[1].replace(/\/?$/, '/');
                break;
            }
        }
        // Trust an https pim:storage claim (it may be cross-origin, as with Inrupt
        // PodSpaces), but reject a non-https or private-IP claim and derive the root
        // from the WebID path instead of collapsing to the bare origin.
        if (storageRoot && (!storageRoot.startsWith('https://') || _isPrivateIp(storageRoot))) {
            storageRoot = null;
        }
        if (!storageRoot) storageRoot = fromWebId;
        _cachedStorageRoot = storageRoot; // bare root — pod.js owns the proxion/ prefix
        // Persist only a same-origin root as the fast-path cache, bound to this
        // WebID; a cross-origin pim:storage stays in memory and is re-derived
        // (authoritatively) next session so a persisted value can never point off
        // the WebID's origin, nor be adopted by a different account.
        _persistRoot(storageRoot, webId);
        return _cachedStorageRoot;
    } catch {
        clearTimeout(timeout);
        if (!current()) return null;
        _cachedStorageRoot = fromWebId;
        return fromWebId;
    }
}

export function podStorageRoot() {
    const webId = boundWebId();
    if (_cachedStorageRoot) return _cachedStorageRoot;
    if (!webId) return null;
    const cached = _readPersistedRoot(webId);
    if (cached) {
        _cachedStorageRoot = cached;
        return _cachedStorageRoot;
    }
    // Derive from the WebID (un-poisonable). A cross-origin pim:storage pod fills
    // _cachedStorageRoot via discoverStorageRoot, which onPodLoggedIn awaits before
    // any pod I/O, so the sync fallback here is only used pre-discovery.
    return _rootFromWebId(webId);
}
