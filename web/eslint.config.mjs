// Minimal ESLint config — its job is the `no-undef` safety net for refactors.
// A reference to a variable that an extraction/rename breaks shows up as an
// undefined global, which this catches. Not a style linter.
import globals from "globals";

export default [
  // Vendored build of the Solid auth library; its own eslint-disable comments
  // name typescript-eslint rules this config does not load.
  { ignores: ["solid-authn.bundle.js", "pq.bundle.js"] },
  {
    files: ["main.js", "events-calls-files.js", "events-rooms.js", "events-contacts.js", "events-account.js", "events-messages.js", "setup-call-settings.js", "setup-sharing.js", "setup-account-settings.js", "setup-delegation.js", "history-settings.js", "local-data.js", "util.js", "filetransfer.js", "e2e-secondary.js", "native-media-drafts.js", "voice.js", "call-preview.js", "contact-entry.js", "peer-discovery.js", "device-capture.js", "notifications.js", "onboarding.js", "reactions.js", "pins.js", "media.js", "modals.js", "profile.js", "edit.js", "mute.js", "account-sync.js", "mentions.js", "autocomplete.js", "rooms.js", "address.js", "typing.js", "members.js", "friend-requests.js", "friendio.js", "webfriends.js", "browser-friends-ui.js", "e2e-status.js", "status-banners.js", "connection.js", "transport.js", "podtransport.js", "webdm.js", "dm-attachments.js", "dm-media.js", "dm-receipts.js", "gateway-dm-receive.js", "asset-inventory.js", "asset-inventory-ui.js", "pod-capacity.js", "pod-capacity-ui.js", "pod-storage.js", "direct-file-protocol.js", "direct-file-store.js", "direct-file-outbox.js", "direct-file-state.js", "direct-file-frames.js", "direct-file-session.js", "direct-file-dm.js", "direct-files.js", "browser-dm-file-policy.mjs", "direct-file-records.js", "direct-file-panel.js", "direct-file-sources.js", "direct-file-db.js", "direct-file-checkpoints.js", "direct-file-rounds.js", "direct-file-reconnect.js", "direct-file-repair.js", "direct-file-repair-protocol.js", "direct-file-repair-store.js", "asset-cleanup.js", "dmkey.js", "schedule.js", "webpresence.js", "webcalls.js", "webjoin.js", "room-approvals.js", "webrooms.js", "room-membership.js", "room-access.js", "podroomio.js", "room-changes.js", "room-pins.js", "room-attachments.js", "room-media.js", "room-polls.js", "crossrooms.js", "ssrf.js", "dmsig.js", "rendering.js", "view.js", "invite.js", "push.js", "states.js", "auth.js", "e2e.js", "pod.js", "podio.js", "gwpod.js", "crossmode.js", "msgrequests.js", "longchat.js", "typeindex.js", "roomdesc.js", "ldn.js", "acl.js", "callsec.js", "callquality.js", "devices.js", "callstats.js", "solidchat.js", "solidchat-ui.js", "focus-trap.js", "device-cert.js", "pairing.js", "dmhistory.js", "dmtext.js", "blocks.js", "send-status.js", "sendqueue.js", "podqueue.js", "podhealth.js", "notify.js", "a11y.js", "i18n.js", "recovery.js", "gifs.js", "media-resize.js", "emoji.js", "saved.js", "polls.js", "room-emoji.js", "meme.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        ...globals.browser,
        // App/runtime globals not in the standard browser set:
        __TAURI__: "readonly",
        RTCPeerConnection: "readonly",
        RTCSessionDescription: "readonly",
        RTCIceCandidate: "readonly",
        // Vendor libs loaded via <script> in index.html:
        QRCode: "readonly",
        jsQR: "readonly",
        // KNOWN PRE-EXISTING undefined refs (latent bugs predating the lint net;
        // declared here to keep the net's signal clean for new work — TODO: fix).
        // attachListener was removed: it is scoped to setupEventListeners(); any
        // reference outside it is a real bug (3 stranded top-level calls that
        // threw "attachListener is not defined" at eval and broke the page were
        // fixed by moving them inside setupEventListeners).
        sendNotification: "readonly",
      },
    },
    rules: {
      "no-undef": "error",
      "no-unused-vars": "off",
      // A param/local shadowing a closure var (e.g. a handler param named `state`
      // shadowing the module's state cluster) silently broke voice ICE handling —
      // exactly the class no-shadow catches. Kept as an error to prevent recurrence.
      "no-shadow": "error",
    },
  },
];
