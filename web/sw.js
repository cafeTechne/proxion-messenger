const CACHE = "proxion-shell-v563";
// Only the English locale is precached. The page announces its active locale
// (see the message handler below) and that one file is cached on demand, so a
// first install does not download the other fifteen.
const LOCALES = ["en", "ja", "zh-hans", "zh-hant", "ko", "de", "fr", "es", "pt", "uk", "it", "pl", "tr", "vi", "id", "ar"];

const SHELL = [
  "./",
  "index.html",
  "style.css",
  "boot.js",
  "applock-gate.js",
  "main.js",
  "local-data.js",
  "history-settings.js",
  "i18n.js",
  "theme.js",
  "theme-boot.js",
  "locales/en.json",
  "util.js",
  "e2e-secondary.js",
  "voice.js",
  "call-preview.js",
  "contact-entry.js",
  "peer-discovery.js",
  "device-capture.js",
  "notifications.js",
  "onboarding.js",
  "reactions.js",
  "pins.js",
  "media.js",
  "modals.js",
  "forwarding.js",
  "notification-navigation.js",
  "profile.js",
  "edit.js",
  "mute.js",
  "account-sync.js",
  "mentions.js",
  "autocomplete.js",
  "rooms.js",
  "address.js",
  "typing.js",
  "members.js",
  "friend-requests.js",
  "friendio.js",
  "webfriends.js",
  "browser-friends-ui.js",
  "e2e-status.js",
  "status-banners.js",
  "connection.js",
  "transport.js",
  "podtransport.js",
  "web-account.js",
  "webdm.js",
  "dm-attachments.js",
  "pod-files.js",
  "pod-files-ui.js",
  "dm-media.js",
  "dm-receipts.js",
  "gateway-dm-receive.js",
  "dm-outbox.js",
  "dm-outbox-ui.js",
  "asset-inventory.js",
  "asset-inventory-ui.js",
  "pod-capacity.js",
  "pod-capacity-ui.js",
  "pod-storage.js",
  "direct-file-protocol.js",
  "direct-file-store.js",
  "direct-file-outbox.js",
  "direct-file-state.js",
  "direct-file-frames.js",
  "direct-file-stream.js",
  "opfs-stream-sink.js",
  "opfs-stream-worker.js",
  "gateway-stream-bridge.js",
  "pq.bundle.js",
  "pq-kem.js",
  "pq-channel.js",
  "pq-peers.js",
  "pq-sign.js",
  "pq-wasm.js",
  "pq-worker.js",
  "pq.wasm",
  "file-route.js",
  "photo-metadata.js",
  "room-direct-file.js",
  "room-direct-files.js",
  "room-direct-file-io.js",
  "room-direct-file-panel.js",
  "room-direct-file-runtime.js",
  "native-direct-file-policy.js",
  "crossmode-direct-file.js",
  "native-direct-files.js",
  "routed-direct-files.js",
  "room-e2e.js",
  "room-e2e-keys.js",
  "room-resign.js",
  "device-xwing.js",
  "native-room-keys.js",
  "native-room-e2e.js",
  "sealed-drop.js",
  "crossroom-direct-file.js",
  "native-room-direct-io.js",
  "legacy-attachment-reshare.js",
  "direct-file-session.js",
  "direct-file-dm.js",
  "direct-files.js",
  "browser-dm-file-policy.mjs",
  "direct-file-records.js",
  "direct-file-panel.js",
  "direct-file-sources.js",
  "direct-file-availability.js",
  "direct-file-db.js",
  "direct-file-seal.js",
  "direct-file-journal.js",
  "direct-file-checkpoints.js",
  "direct-file-rounds.js",
  "direct-file-reconnect.js",
  "direct-file-repair.js",
  "direct-file-repair-protocol.js",
  "direct-file-repair-store.js",
  "asset-cleanup.js",
  "dmkey.js",
  "schedule.js",
  "account-transfer.js",
  "webpresence.js",
  "webcalls.js",
  "events-calls-files.js",
  "events-rooms.js",
  "events-contacts.js",
  "events-account.js",
  "events-messages.js",
  "setup-call-settings.js",
  "viewport.js",
  "drawer.js",
  "sealed-local.js",
  "seed-keys.js",
  "install-prompt.js",
  "storage-persist.js",
  "apk-update.js",
  "setup-sharing.js",
  "setup-account-settings.js",
  "setup-delegation.js",
  "room-voice.js",
  "room-voice-io.js",
  "webjoin.js",
  "room-approvals.js",
  "webrooms.js",
  "room-membership.js",
  "room-access.js",
  "podroomio.js",
  "room-changes.js",
  "room-pins.js",
  "room-attachments.js",
  "room-media.js",
  "room-polls.js",
  "crossrooms.js",
  "clientid.jsonld",
  "rendering.js",
  "view.js",
  "invite.js",
  "focus-trap.js",
  "wayfinding.js",
  "tablock.js",
  "settings-panel.js",
  "a11y.js",
  "device-cert.js",
  "pairing.js",
  "ownerclaim.js",
  "recovery.js",
  "key-backup.js",
  "key-backup-pod.js",
  "key-backup-ui.js",
  "key-backup-restore.js",
  "key-clone-notice.js",
  "key-replace.js",
  "gifs.js",
  "media-resize.js",
  "gifmotion.js",
  "dropzone.js",
  "emoji.js",
  "saved.js",
  "sealed-store.js",
  "applock.js",
  "applock-ui.js",
  "applock-vault.js",
  "argon2-wasm.js",
  "argon2-worker.js",
  "argon2.wasm",
  "gateway-unlock.js",
  "reference-navigation.js",
  "blocks.js",
  "gateway-change.js",
  "pq-key-notice.js",
  "peer-key-notice.js",
  "send-status.js",
  "podhealth.js",
  "sendqueue.js",
  "podqueue.js",
  "notify.js",
  "notify-channel.js",
  "polls.js",
  "room-emoji.js",
  "meme.js",
  "dialogs.js",
  "menu.js",
  "errors.js",
  "dmhistory.js",
  "native-edit-codec.js",
  "native-reply-codec.js",
  "native-references.js",
  "native-reaction-codec.js",
  "native-action-codec.js",
  "native-actions.js",
  "native-reaction-store.js",
  "native-reactions.js",
  "native-edit-send.js",
  "native-edit-receive.js",
  "native-edits.js",
  "native-message-ref.js",
  "dmtext.js",
  "push.js",
  "states.js",
  "icons.js",
  "ssrf.js",
  "dmsig.js",
  "auth.js",
  "signin-storage.js",
  "auth-context.js",
  "pod.js",
  "podio.js",
  "gwpod.js",
  "crossmode.js",
  "msgrequests.js",
  "acl.js",
  "longchat.js",
  "typeindex.js",
  "roomdesc.js",
  "ldn.js",
  "callsec.js",
  "callquality.js",
  "devices.js",
  "callstats.js",
  "solidchat.js",
  "solidchat-ui.js",
  "solid-authn.bundle.js",
  "e2e.js",
  "identity.js",
  "connectivity.js",
  "sw-download.js",
  "sw-register.js",
  "manifest.json",
  "icons/icon-192.svg",
  "icons/icon-512.svg",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "icons/apple-touch-icon-180.png",
  "icons/maskable-512.svg",
  "icons/maskable-512.png",
  "vendor/qrcode.min.js",
  "vendor/jsQR.min.js",
];

// On localhost, skip all caching so development changes are always live.
const IS_LOCAL = self.location.hostname === "localhost" ||
  self.location.hostname === "127.0.0.1";

// Runtime-cache only same-origin static assets. Never persist authenticated pod
// GETs or dynamic gateway responses, and keep the cache from growing unbounded.
const STATIC_ASSET = /\.(?:m?js|jsonld|css|svg|png|ico|woff2|json|webmanifest|wasm)$/;

// The page itself must be cached for the worker to be useful offline; the rest
// is cached one by one, so a single asset that 404s (or a gateway that serves
// it with the wrong type) cannot fail the whole install. addAll is atomic and
// one miss used to leave the app with no worker at all: no offline shell, and
// no push over the tunnel.
const SHELL_REQUIRED = ["./", "index.html", "style.css", "boot.js", "main.js"];

// Install fetches bypass the HTTP cache: a CDN max-age would otherwise let the
// new cache hold a new index.html next to a stale main.js.
const fresh = (u) => new Request(new URL(u, self.location).href, { cache: "reload" });

self.addEventListener("install", (e) => {
  if (IS_LOCAL) { self.skipWaiting(); return; }
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL_REQUIRED.map(fresh)).then(() =>
      Promise.allSettled(SHELL.filter((u) => !SHELL_REQUIRED.includes(u)).map((u) => c.add(fresh(u))))
    )).then(() => self.skipWaiting())
  );
});

// A page must never run new HTML with old scripts. Navigations go to the
// network (so auth redirects work), but the shell assets are cache-first from
// this worker's cache, which predates a deploy until the new worker activates.
// So when a navigation's HTML differs from the cached shell, that page's
// assets come from the network as well. Keyed by client id, bounded.
const FRESH_CLIENTS = new Set();
const MAX_FRESH_CLIENTS = 64;

function markFresh(clientId) {
  if (!clientId) return;
  if (FRESH_CLIENTS.size >= MAX_FRESH_CLIENTS) FRESH_CLIENTS.delete(FRESH_CLIENTS.values().next().value);
  FRESH_CLIENTS.add(clientId);
}

// The page's memory cache would otherwise keep reusing an asset under its
// CDN max-age without asking this worker again, so a page could still pair new
// HTML with old scripts. What the worker serves is marked for revalidation,
// which only costs a cache lookup here.
function revalidate(r) {
  if (!r || !r.headers || r.type === "opaque" || r.type === "opaqueredirect") return r;
  try {
    const headers = new Headers(r.headers);
    headers.set("Cache-Control", "no-cache");
    return new Response(r.body, { status: r.status, statusText: r.statusText, headers });
  } catch (_) {
    return r;
  }
}

async function matchesShell(response) {
  try {
    const cached = await (await caches.open(CACHE)).match("index.html");
    if (!cached || !response.ok) return false;
    const [a, b] = await Promise.all([response.clone().text(), cached.text()]);
    return a === b;
  } catch (_) {
    return false;
  }
}

// In-memory streamed downloads. Plaintext chunks pass straight from the page
// to the ReadableStream response over a MessageChannel, one chunk per pull,
// and are never written to Cache Storage, IndexedDB, or OPFS.
const DOWNLOAD_PREFIX = "__proxion_download__/";
const DOWNLOAD_TTL_MS = 30000;
const MAX_DOWNLOADS = 16;
const DOWNLOADS = new Map();
const SAFE_MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;
const ACTIVE_MIME = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/xml",
  "application/xml",
]);

function _downloadBase() {
  const scope = (self.registration && self.registration.scope) || "./";
  const path = new URL(scope, self.location.href).pathname;
  return (path.endsWith("/") ? path : path + "/") + DOWNLOAD_PREFIX;
}

function _randomToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

function _encodeRFC5987(str) {
  const bytes = new TextEncoder().encode(str);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    const ok = (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) ||
      (b >= 0x30 && b <= 0x39) ||
      b === 0x21 || b === 0x23 || b === 0x24 || b === 0x26 || b === 0x2b ||
      b === 0x2d || b === 0x2e || b === 0x5e || b === 0x5f || b === 0x60 ||
      b === 0x7c || b === 0x7e;
    out += ok ? String.fromCharCode(b) : "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

function _contentDisposition(name) {
  const raw = typeof name === "string" ? name : "";
  // eslint-disable-next-line no-control-regex
  let clean = raw.replace(/[\x00-\x1f\x7f]/g, "").replace(/[\\/]/g, "_").trim().slice(0, 255);
  if (!clean || clean === "." || clean === "..") clean = "download";
  let ascii = clean.replace(/[^\x20-\x7e]/g, "_").replace(/["\\;]/g, "_").trim();
  if (!ascii || /^[._\s]+$/.test(ascii)) ascii = "download";
  return `attachment; filename="${ascii}"; filename*=UTF-8''${_encodeRFC5987(clean)}`;
}

function _safeContentType(mime) {
  if (typeof mime !== "string") return "application/octet-stream";
  const base = mime.split(";")[0].trim().toLowerCase();
  if (SAFE_MIME.test(base) && !ACTIVE_MIME.has(base)) return base;
  return "application/octet-stream";
}

function _registerDownload(e) {
  const d = e.data;
  const port = e.ports && e.ports[0];
  if (!port) return;
  if (!d || typeof d.size !== "number" || !Number.isSafeInteger(d.size) || d.size < 0) {
    try { port.postMessage({ type: "error", reason: "invalid" }); } catch (_) {}
    try { port.close(); } catch (_) {}
    return;
  }
  if (DOWNLOADS.size >= MAX_DOWNLOADS) {
    try { port.postMessage({ type: "error", reason: "busy" }); } catch (_) {}
    try { port.close(); } catch (_) {}
    return;
  }
  const id = _randomToken();
  const url = new URL(_downloadBase() + id, self.location.origin).href;
  let finishClaim = () => {};
  const claimDone = new Promise((resolve) => { finishClaim = resolve; });
  if (typeof e.waitUntil === "function") e.waitUntil(claimDone);
  const entry = {
    id,
    port,
    name: d.name,
    type: d.mime,
    size: d.size,
    timer: null,
    finishClaim,
  };
  entry.timer = setTimeout(() => {
    if (!DOWNLOADS.delete(id)) return;
    try { port.postMessage({ type: "expired" }); } catch (_) {}
    try { port.close(); } catch (_) {}
    finishClaim();
  }, DOWNLOAD_TTL_MS);
  port.onmessage = (ev) => {
    if (ev.data && ev.data.type === "cancel") {
      if (DOWNLOADS.delete(id)) {
        clearTimeout(entry.timer);
        try { port.close(); } catch (_) {}
        finishClaim();
      }
    }
  };
  DOWNLOADS.set(id, entry);
  try { port.postMessage({ type: "ready", url }); } catch (_) {
    if (DOWNLOADS.delete(id)) {
      clearTimeout(entry.timer);
      try { port.close(); } catch (_) {}
      finishClaim();
    }
  }
}

function _serveDownload(e, id, hasSearch) {
  if (hasSearch || !DOWNLOADS.has(id)) {
    e.respondWith(new Response("Not Found", {
      status: 404,
      headers: { "Cache-Control": "no-store" },
    }));
    return;
  }
  const entry = DOWNLOADS.get(id);
  DOWNLOADS.delete(id);
  clearTimeout(entry.timer);
  entry.finishClaim();

  let finishStream = () => {};
  const streamDone = new Promise((resolve) => { finishStream = resolve; });
  if (typeof e.waitUntil === "function") e.waitUntil(streamDone);

  let closed = false;
  let cleaned = false;
  let sent = 0;
  let streamController = null;
  let pendingResolve = null;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { entry.port.onmessage = null; } catch (_) {}
    if (pendingResolve) {
      const resolvePending = pendingResolve;
      pendingResolve = null;
      resolvePending();
    }
    try { entry.port.close(); } catch (_) {}
    finishStream();
  };

  const fail = (err) => {
    if (closed) return;
    closed = true;
    try {
      if (streamController) streamController.error(err);
    } catch (_) {}
    cleanup();
  };

  entry.port.onmessage = (ev) => {
    if (closed) return;
    const msg = ev.data || {};
    if (msg.type === "chunk") {
      let bytes = null;
      if (msg.chunk instanceof Uint8Array) bytes = msg.chunk;
      else if (ArrayBuffer.isView(msg.chunk)) {
        bytes = new Uint8Array(msg.chunk.buffer, msg.chunk.byteOffset, msg.chunk.byteLength);
      } else if (msg.chunk instanceof ArrayBuffer) {
        bytes = new Uint8Array(msg.chunk);
      }
      if (!bytes) {
        try { entry.port.postMessage({ type: "cancel" }); } catch (_) {}
        fail(new Error("Invalid chunk"));
        return;
      }
      if (sent + bytes.byteLength > entry.size) {
        try { entry.port.postMessage({ type: "cancel" }); } catch (_) {}
        fail(new Error("Download size exceeded"));
        return;
      }
      sent += bytes.byteLength;
      try {
        streamController.enqueue(bytes);
      } catch (err) {
        try { entry.port.postMessage({ type: "cancel" }); } catch (_) {}
        fail(err);
        return;
      }
      if (pendingResolve) {
        const resolvePending = pendingResolve;
        pendingResolve = null;
        resolvePending();
      }
      return;
    }
    if (msg.type === "end") {
      if (sent !== entry.size) {
        fail(new Error("Download truncated"));
        return;
      }
      closed = true;
      try { streamController.close(); } catch (_) {}
      try { entry.port.postMessage({ type: "done" }); } catch (_) {}
      cleanup();
      return;
    }
    if (msg.type === "error") {
      fail(new Error(typeof msg.message === "string" ? msg.message : "Download failed"));
      return;
    }
    if (msg.type === "cancel") {
      fail(new Error("Download cancelled"));
    }
  };

  const stream = new ReadableStream({
    start(controller) {
      streamController = controller;
      try {
        entry.port.postMessage({ type: "started" });
      } catch (_) {
        fail(new Error("Download channel closed"));
      }
    },
    pull(controller) {
      streamController = controller;
      if (closed) return;
      return new Promise((resolve) => {
        pendingResolve = resolve;
        try {
          entry.port.postMessage({ type: "pull" });
        } catch (_) {
          fail(new Error("Download channel closed"));
        }
      });
    },
    cancel() {
      if (closed) return;
      closed = true;
      try { entry.port.postMessage({ type: "cancel" }); } catch (_) {}
      cleanup();
    },
  }, { highWaterMark: 0 });

  e.respondWith(new Response(stream, {
    status: 200,
    headers: {
      "Content-Disposition": _contentDisposition(entry.name),
      "Content-Type": _safeContentType(entry.type),
      "Content-Length": String(entry.size),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    },
  }));
}

// The page tells the worker which locale it runs in; cache that file so the
// shell boots offline in it. Anything not in LOCALES is ignored.
self.addEventListener("message", (e) => {
  const d = e.data;
  if (d && d.type === "stream-download-register") { _registerDownload(e); return; }
  if (IS_LOCAL || !d || d.type !== "cache-locale" || !LOCALES.includes(d.code)) return;
  const url = "locales/" + d.code + ".json";
  e.waitUntil(
    caches.open(CACHE).then(async (c) => {
      if (!(await c.match(new URL(url, self.location).href))) await c.add(fresh(url));
    }).catch(() => {})
  );
});

// A release replaces the cache while pages of the old version are still open.
// Their lazy imports (and the hashed chunks of the bundled build) are not in
// the new cache and are gone from the server, so they would 404 mid-session.
// The newest previous cache therefore outlives one release; it is only ever
// read when the current cache and the network both miss (see staleCopy), and
// the next release deletes it.
const cacheVersion = (k) => { const m = /^proxion-shell-v(\d+)/.exec(k); return m ? Number(m[1]) : -1; };

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => {
      const older = keys.filter((k) => k !== CACHE && cacheVersion(k) >= 0)
        .sort((a, b) => cacheVersion(b) - cacheVersion(a));
      const keep = older[0];
      return Promise.all(keys.filter((k) => k !== CACHE && k !== keep).map((k) => caches.delete(k)));
    }).then(() => self.clients.claim())
  );
});

// The current cache only: an older generation must never answer a request the
// current one can serve, or a new page would get old scripts.
const inCurrent = (req) => caches.match(req, { cacheName: CACHE });

// What a page of the previous version asked for and the server no longer has.
const staleCopy = (req) => caches.match(req).catch(() => undefined);

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);

  // Never intercept WebSocket upgrades or gateway API calls
  if (url.protocol === "ws:" || url.protocol === "wss:") return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/ws")) return;

  // Never touch cross-origin requests (e.g. authenticated pod GETs via
  // solidSession.fetch) or non-GET methods: caching them would serve stale
  // realtime reads and leak authenticated pod responses into shared storage.
  if (e.request.method !== "GET" || url.origin !== self.location.origin) return;

  // One-time in-memory streamed downloads (also enabled on localhost).
  const dlBase = _downloadBase();
  if (url.pathname.startsWith(dlBase)) {
    _serveDownload(e, url.pathname.slice(dlBase.length), url.search !== "");
    return;
  }

  // On localhost: always go to the network so code changes are immediate.
  if (IS_LOCAL) return;

  // Network-first for navigations (so auth redirects work); the offline
  // fallback is the shell cached at install, the same generation as its
  // assets. A navigation is never written to the cache: that would pair new
  // HTML with old assets offline (and could persist an OIDC callback URL).
  if (e.request.mode === "navigate") {
    e.respondWith(
      fetch(e.request)
        .then(async (r) => {
          if (!(await matchesShell(r))) markFresh(e.resultingClientId);
          return r;
        })
        .catch(() => inCurrent("index.html"))
    );
    return;
  }

  // A page whose HTML is newer than this cache: its assets from the network,
  // revalidated, and not stored (the cache stays one consistent generation).
  if (FRESH_CLIENTS.has(e.clientId)) {
    e.respondWith(fetch(e.request, { cache: "no-cache" }).catch(() => caches.match(e.request)).then(revalidate));
    return;
  }

  // Cache-first for shell assets
  e.respondWith(
    inCurrent(e.request).then(
      (cached) =>
        cached ||
        fetch(e.request).then((r) => {
          // A file the server dropped in a release: the old page still needs it.
          if (!r.ok && STATIC_ASSET.test(url.pathname)) return staleCopy(e.request).then((old) => old || r);
          // Only ever persist same-origin static assets, not arbitrary r.ok
          // responses (which would grow the cache without bound).
          if (r.ok && STATIC_ASSET.test(url.pathname)) {
            const clone = r.clone();
            // A failed write (quota, eviction) only costs the cache entry. Left
            // unhandled it logs an uncaught rejection in the worker console.
            caches.open(CACHE).then((c) => c.put(e.request, clone)).catch(() => {});
          }
          return r;
        }, (err) =>
          // The network is down for a file only an older release has cached.
          staleCopy(e.request).then((old) => { if (old) return old; throw err; }))
    ).then(revalidate)
  );
});

// i18n mirror (G4): the SW can't import i18n.js or read localStorage, so read
// the locale's push strings from the IndexedDB copy i18n.js writes on boot.
// Falls back to English if the app has never run since install.
function _i18nPush() {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open("proxion-i18n", 1);
      req.onupgradeneeded = () => { try { req.result.createObjectStore("kv"); } catch (_) { } };
      req.onsuccess = () => {
        try {
          const g = req.result.transaction("kv", "readonly").objectStore("kv").get("push");
          g.onsuccess = () => resolve(g.result || null);
          g.onerror = () => resolve(null);
        } catch (_) { resolve(null); }
      };
      req.onerror = () => resolve(null);
    } catch (_) { resolve(null); }
  });
}

// Web Push: a content-free wake-up by contract. The payload may carry only a
// type, a thread id and a recipient tag; any title, body or name in it is
// ignored, an empty or unreadable payload is fine, and the notification text
// always comes from the local i18n mirror. Push relays never carry plaintext.
const PUSH_KINDS = new Set(["message", "dm", "invite", "missed_call"]);
function _wakeFields(event) {
  let data = null;
  try { data = event.data ? event.data.json() : null; } catch (_) { data = null; }
  if (!data || typeof data !== "object" || Array.isArray(data)) data = {};
  const str = (v, max) => (typeof v === "string" && v.length <= max ? v : "");
  const type = PUSH_KINDS.has(data.type) ? data.type : "message";
  return { type, thread_id: str(data.thread_id, 4096), recipient_tag: str(data.recipient_tag, 128) };
}

self.addEventListener("push", (event) => {
  event.waitUntil((async () => {
    const wake = _wakeFields(event);
    const i18n = await _i18nPush();
    const threadId = wake.thread_id;
    const isInvite = wake.type === "invite";
    const isMissedCall = wake.type === "missed_call";
    await self.registration.showNotification(
      "Proxion",
      {
        body: isMissedCall ? ((i18n && i18n.missedCall) || "Missed call")
          : isInvite ? ((i18n && i18n.newInvite) || "New chat invitation")
            : ((i18n && i18n.newMessage) || "New message"),
        // PNG, not SVG — several platforms ignore SVG notification icons.
        // Relative so they resolve under the SW scope at any base path.
        icon: "icons/icon-192.png",
        badge: "icons/icon-192.png",
        // Per-thread tag so different conversations don't collapse into one;
        // invitations get their own tag so they never merge with messages.
        tag: isMissedCall ? "proxion-missed-call" : isInvite ? "proxion-invite" : (threadId ? ("proxion-" + threadId) : "proxion-msg"),
        renotify: true,
        data: {
          thread_id: threadId, type: wake.type, recipient_tag: wake.recipient_tag,
          created_at: Date.now(), id: crypto.randomUUID()
        },
      }
    );
  })());
});

function _handleNotificationClick(event) {
  event.notification.close();
  const data = event.notification.data || {};
  const intent = {
    thread_id: typeof data.thread_id === "string" ? data.thread_id : "",
    kind: data.type || "message", recipient_tag: data.recipient_tag || "",
    created_at: data.created_at, id: data.id
  };
  const app = new URL(self.registration.scope || "./", self.location.href);
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      const eligible = clients.filter(client => {
        try {
          const url = new URL(client.url);
          return url.origin === app.origin && (url.pathname === app.pathname || url.pathname === app.pathname + "index.html") && "focus" in client;
        } catch (_) { return false; }
      });
      const client = eligible.find(client => client.focused) || eligible[0];
      if (client) {
        client.postMessage({ type: "notification-navigation", intent });
        return client.focus();
      }
      app.searchParams.set("notification", JSON.stringify(intent));
      if (self.clients.openWindow) return self.clients.openWindow(app.href);
    })
  );
}
self.addEventListener("notificationclick", _handleNotificationClick);
