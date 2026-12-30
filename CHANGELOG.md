# Changelog

## Unreleased

- **Send files through your pod.** When two devices cannot connect, a direct message can carry a file through the sender's pod: encrypted, readable only by the recipient, deleted once saved, up to 512 MB.
- **No built-in public relay.** The free relay the app could opt into no longer exists, so the setting is gone. Calls use a direct connection or a relay you add.
- **Agent DMs.** `proxion-mcp` with a saved identity sends and reads end-to-end encrypted direct messages, and can show and check safety numbers.

## 0.4.1

The first packaged build of 0.4: it includes everything listed under 0.4.0.

- **Offline messages.** An encrypted DM sent while the recipient was offline on the same gateway is now delivered and readable when they return.
- **Agents in encrypted rooms.** `proxion-mcp` with a saved identity joins encrypted rooms, gets the key from the owner, and reads and writes without sending plain text to the gateway.
- **Desktop pod DMs.** A message that cannot be decrypted is shown as such, and a contact who restored their keys can start a new session.
- **Android.** Call permissions are declared, the app uses the project icon and cloud backup of its data is off.
- **Dependencies.** `zbus` 6.9.0 where the dependency tree allows it (RUSTSEC-2026-0724).

## 0.4.0

Encryption at rest everywhere, key backups you control, and an interface reworked for phones and screen readers.

- **App Lock is required.** Every account now has an App Lock, and local history, keys, settings, queues and file bytes are sealed under it in the browser and in the desktop gateway. The desktop gateway keeps its database in SQLCipher and its keys in an encrypted vault, unlocks with the App Lock key plus a keychain device secret, and receives deliveries while locked into a post-quantum sealed spool. App Lock's Argon2id runs as a reproducible wasm module in a throwaway Worker, and a mode that needs both the passphrase and a passkey is available.
- **Key backups.** A browser can save an encrypted key backup to an owner-only container in its pod or download it as a file, protected by a recovery code or a passphrase of at least 12 characters. Keys can be restored at sign-in or from Settings, and Settings shows whether a pod backup exists. The desktop gateway reads and writes the same v2 format.
- **Replace my keys.** If a backup or device may be compromised, a browser can change its backup code or make new keys. Contacts start a fresh post-quantum session on their next message, call invites and room keys made for the old keys still open, and your own earlier room deletes, edits, reactions, votes and pins are signed again so other members keep seeing them. An old browser whose keys were restored elsewhere gets a warning and stops publishing.
- **Post-quantum in the browser.** ML-KEM-1024 and ML-DSA-87 run as wasm in a Worker, cross-checked against the native core. Contacts' post-quantum signing keys are pinned, a changed key shows a banner, and a contact whose E2E key changed now gets a lasting notice in the conversation until you compare safety numbers or dismiss it.
- **Rust security core.** Vault, seal and envelope formats are implemented in Rust, with an optional build on the AWS-LC FIPS module.
- **Phones and tablets.** The web app installs to the home screen, asks the browser to keep stored data, lifts the composer above the keyboard, and uses 44px touch targets. A phone and tablet layout smoke runs in CI. Settings shows the real closed-app notification status, and push wake-ups carry no message content or names.
- **Accessibility and wording.** Icon-only buttons and fields have names, dialogs focus their first control and keep confirmations and the lock screen on top, safety numbers and codes stay left to right in every language, and presence no longer relies on colour alone. The interface uses one name for each thing, errors say what to do next, and every locale is fully translated.
- **Android groundwork.** The desktop app is split into a library that can also build for Android, and an opt-in update check for a sideloaded APK is in place.
- **Fixed.** A room deleted during its pod setup stays deleted, relayed DMs and broadcasts stay off unauthenticated sockets, inherited ACP grants are denied outside a resource's audience, and planted signatures in a room can no longer hide a member's real ones.
- **Changed.** Emoji in the interface are replaced with outline icons, and linked devices that cannot decrypt a copy say so instead of dropping it.

## 0.3.2

Files and calls without a middleman, and stronger post-quantum keys.

- **Stronger key sizes.** Key exchange and signatures now use the CNSA 2.0 sizes: ML-KEM-1024
  with P-384 for room keys, sealed drops, device keys and direct files, and ML-DSA-87 for
  signatures.
- **App lock and encryption at rest.** An optional app lock unlocks with your device or a
  passphrase, relocks when idle, and slows down repeated wrong guesses. When it is on, local
  message history and other stored data are sealed with its key.
- **Files go device to device.** Gateways and Solid pods no longer store new file bytes, in DMs
  or in rooms (desktop or browser). The sender's device offers the file and the recipient's device
  fetches it directly, so downloading a direct file needs the sender or a member who already has a
  copy to be online. File bytes already stored on a gateway and old unsent browser drafts are
  removed on upgrade, while previously received pod files remain readable.
- **Files in encrypted native rooms.** Encrypted rooms on the desktop app carry files and voice
  messages, with only a sealed offer passing through the room.
- **Same-gateway files.** Two accounts on one gateway, or an account and its linked device,
  can send each other files directly.
- **Calls need no outside relay by default.** The free public TURN relay is now opt-in under
  Settings > Calls. A gateway with an open UDP port runs its own TURN relay: it turns on by
  itself when the gateway has a STUN port and a public address and no `TURN_URL` is set, and
  `PROXION_TURN_ENABLED=0` turns it off. It has per-call and global rate limits, a configurable
  port range, and refuses to relay to private addresses or to itself.
- **Linked-device alerts.** Linking a new device to your account now shows an alert on your
  other devices, and linked devices no longer copy chat history from each other. A message
  from someone on your gateway after you link a device stays in your existing conversation
  with them instead of opening a second one.
- **Desktop app on Tauri 2.** The desktop shell moves to Tauri 2, which drops old GTK and
  WebKit bindings and the crates with open advisories behind them. Web code in the app may
  call only the plugin commands it uses. Existing installs keep their data and update in place.
- **New icon.** The app, tray, installers and web app use the Proxion logo.
- **Fixed.** A newly created room now opens right away on slower machines too.
- **Removed.** The Cloudflare tunnel, hole punching, the WireGuard overlay, the `proxion`
  command line tool (agents run `proxion-mcp init`), the gateway-side DM ratchet, the old
  Python library API, and the security-operations console.

## 0.2.6

Private where it counts, and easier on the eyes.

- **More of a DM is end-to-end encrypted.** Edits, reactions and files in an encrypted DM now
  go through the same ratchet as the messages, and the gateway forwards them without reading
  them. Each linked device keeps its own ratchet state on your pod.
- **One safety number per contact.** The bar under the chat header and the Verify dialog show
  the same number, computed in your browser from the keys that encrypt the conversation. Both
  people see the same digits, and a verification resets if the contact's key changes.
  Contacts verified through the old bar need checking once more.
- **Calls work in more places.** Calls between two accounts on the same gateway connect, and
  phones get the full set of call controls.
- **A redesigned interface.** A light theme alongside the dark one, two-pane settings that
  save as you type, one style for every dialog and menu, a single icon set, and better phone
  layouts. Polls, voice notes, scheduled messages and the disappearing timer were fixed along
  the way, and the new interface is translated into 15 languages.
- **Accessibility.** Dialogs make the rest of the page inert, every flow works from the
  keyboard, controls stay visible in forced-colors mode, and contrast is checked in both
  themes.
- **Hardened.** A round of security fixes across the gateway, federation and the web client,
  including path traversal on pod writes, the API token served over the public link, block
  and mute gaps on multi-device and room paths, and revocations that did not survive a
  restart. The device pairing code is now 8 digits.
- **For agents.** An MCP server lets AI agents take part in chats as their own signed
  identities, under the same consent rules as people.
- Browser tests covering DMs, reactions, linked devices and calls across two gateways now run
  on every push.

## 0.2.5

Plays well with the rest of the Solid world.

- **Your identity shows a name in other Solid apps.** When your pod is connected, Proxion
  writes your display name to your WebID profile, so apps like SolidOS show a person, not an
  opaque id.
- **Rooms are more interoperable.** Replies and reactions in shared rooms are now written in
  the standard Solid terms other apps understand, so a room opened in another Solid app shows
  its threading and reactions, not just plain messages.
- **Works with more servers.** Proxion now speaks Access Control Policy, so it can grant
  access on ACP-based Solid servers, not only Web Access Control ones. Access-control
  resources are discovered from the server rather than guessed, and edits are sent in the
  Solid-standard patch format.
- **More resilient real-time.** Live updates fall back to an HTTP streaming channel where a
  server offers it, in addition to WebSockets.
- The project now ships a cited, per-requirement Solid specification compliance report
  (docs/SOLID_COMPLIANCE.md), and accessibility is checked automatically, including the call
  screens.

## 0.2.4

Connect your phone, with the gateway hardened for it.

- **Connect a phone.** A new button opens a secure public link to your gateway and
  shows a QR code your phone scans to start chatting over HTTPS, no port forwarding or
  reverse proxy to set up. When a message cannot go through, the app now also tells you how
  long the other side has been offline.
- **Hardened for exposure.** Opening the link forces sign-in verification on, so the
  gateway is never reachable without it, and only you can open or close your own link.
- **Reproducible across machines.** With the pinned toolchain the gateway builds
  byte-for-byte identically on any machine, and you can check your own build against a
  published digest.

## 0.2.3

Talks to more servers, and tells you when a message is really stuck.

- **JSS pods now work.** The gateway connects to a JavaScript Solid Server the same way it
  connects to a Community Solid Server, with the server auto-detected from its URL. You can
  now point Proxion at CSS, JSS, or NSS.
- **Honest delivery status.** When a message cannot reach a contact, the app tells you how
  long their gateway has been unreachable instead of leaving it in a silent pending state.
- **Reproducible builds.** The bundled gateway builds byte-for-byte identically from the
  same source, and CI checks this on every change. See docs/VERIFYING.md.
- The gateway now reports its real version, and the web styles were consolidated for
  consistency.

## 0.2.2

Updates itself now. This is the first signed release, which turns on in-app updating.

- **Update from inside the app.** A running desktop install checks for a new signed
  release, verifies it against a built-in key, and updates in place on your say-so, so you
  no longer download and reinstall from GitHub by hand. There is a banner when an update is
  ready and a Check for updates button in Settings, App. Updates are verified with the
  project's own key, no Apple or Microsoft involved. From this release forward, upgrades
  are automatic.

## 0.2.1

Calls that connect and verify. This release makes a first call work on real networks,
proves who you are talking to, and smooths the first five minutes.

### Calls

- **Calls connect out of the box, even on restrictive networks.** A call between two
  people behind strict or mobile (CGNAT) networks needs a relay to get through. Proxion
  now uses a free public relay by default, the same way it already uses public STUN, so
  most of these calls just connect with nothing to configure. The media stays end-to-end
  encrypted; a relay only ever forwards ciphertext, and only for calls with no direct path.
- **Know before you call.** Settings, Calls has a connectivity self-test that reports
  whether your network is reachable and whether a relay is available, so a restrictive
  network is diagnosed up front instead of a call failing mysteriously.
- **Add your own relay in the app.** Paste a TURN relay (your provider's or your own) in
  Settings, Calls, used on your next call with no config files or restart. You can also
  turn the default public relay off.
- **Verified means verified, across gateways.** A call signs its media fingerprint with
  your identity, and the other side binds it to the contact they know, so a call reads
  Verified even between two different gateways. A tampered media channel is now refused,
  not just flagged, and a call from a contact known to sign that arrives stripped of its
  proof is refused as a downgrade. See [docs/CALLS.md](docs/CALLS.md).

### First run

- **A plainer, shorter start.** The welcome screen drops the jargon, the premature
  presence step is gone, and starting with no account is a first-class choice rather than
  hidden advanced text. The finish screen and empty state explain what to do next.

### Privacy and correctness

- **Blocks are per account.** On a gateway shared by more than one person, one account's
  block no longer affects another. Blocking also matches a contact regardless of which
  identity form a check uses, so a block can no longer silently miss.

### Under the hood

- One identity model with a single place that answers who a message, call, or contact
  belongs to, documented in [docs/IDENTITY.md](docs/IDENTITY.md), replacing the scattered
  per-surface logic behind several past bugs.
- App-visible text follows the project writing rules, checked automatically.

## 0.2.0

Cross-app reach and real calls. This release makes Proxion interoperate across the
Solid ecosystem end to end, and turns the WebRTC stack into voice and video calls that
are verified to work between two people.

### Cross-app interoperability

- **Discover chats by WebID.** Point Proxion at a contact's WebID to list the chats
  they host (from their public type index) and join one through the access-checked join.
- **Invitations over the Solid inbox.** Hosting a conversation with a participant drops
  an ActivityStreams `Invite` in their `ldp:inbox` (Linked Data Notifications), which any
  Solid app can produce or consume. Pick a `foaf:knows` contact by name instead of
  pasting a WebID.
- **Invitations arrive live, and even when the app is closed.** New invitations show up
  in real time over the Solid Notifications channel, with a toast and an unread badge.
  When the app is closed, a reachable gateway relays a Web Push, or an always-on gateway
  behind NAT can poll your inbox over an outbound connection instead. The settings panel
  states honestly whether closed-app push is active for your setup. See
  [docs/NOTIFICATIONS.md](docs/NOTIFICATIONS.md).

### Calls

- **1:1 and group video calls with screen sharing**, on top of the existing voice.
  Group calls are a peer-to-peer mesh with no media server.
- **End-to-end secure.** Media is DTLS-SRTP encrypted between the peers; the gateway
  relays only signaling and a TURN relay sees only ciphertext. Each side signs its DTLS
  fingerprint with its identity key, surfaced as a Verified or Unverified status. See
  [docs/CALLS.md](docs/CALLS.md).
- **Adaptive quality** with an Auto / High / Standard / Data-saver control; group calls
  divide the bitrate budget across the mesh.
- **A real call surface:** a pre-join camera and microphone preview with device pickers,
  fullscreen video, an active-speaker highlight, a live connection-quality indicator, and
  a responsive layout.
- **Missed and offline calls.** A call to an offline contact now sends a privacy-
  preserving missed-call push and tells the caller the contact is unavailable, instead of
  ringing into the void. Cross-gateway 1:1 calls route their answer and ICE by WebID.

### Security and quality

- A security review of the new interop and call surface, written up in
  [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md), with fixes for an inbox read bound, a
  gateway inbox-poll SSRF, an unbounded poll state set, and divergent-fingerprint SDP.
- A real two-party call test (two gateways, two browsers) that established bidirectional
  video and, in doing so, caught and fixed four call bugs.
- The Solid Chats interop UI is now localized across all six languages.
