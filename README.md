<div align="center">

# Proxion

**Private messaging that you actually own.**

Chat, voice, and video with real end-to-end encryption, where your conversations live in
storage you control instead of a company's servers. Built on the open
[Solid](https://solidproject.org) standard. No phone number required. The browser app uses a Solid account; the
local gateway can create an identity on your device.

**Read this in your language:** English · [日本語](README.ja.md) · [中文（简体）](README.zh-Hans.md) · [中文（繁體）](README.zh-Hant.md) · [한국어](README.ko.md) · [Deutsch](README.de.md) · [Français](README.fr.md) · [Español](README.es.md) · [Português](README.pt.md) · [Українська](README.uk.md) · [Italiano](README.it.md) · [Polski](README.pl.md) · [Türkçe](README.tr.md) · [Tiếng Việt](README.vi.md) · [Bahasa Indonesia](README.id.md) · [العربية](README.ar.md)

[![CI](https://github.com/cafeTechne/proxion-messenger/actions/workflows/ci.yml/badge.svg)](https://github.com/cafeTechne/proxion-messenger/actions/workflows/ci.yml)
![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)
![Solid Protocol](https://img.shields.io/badge/built%20on-Solid%20Protocol-7c4dff)
![E2E encrypted](https://img.shields.io/badge/encryption-end--to--end-e94560)
![Accessibility](https://img.shields.io/badge/accessibility-keyboard%20%26%20screen%20reader-4ade80)
![Platforms](https://img.shields.io/badge/platforms-Windows%20%C2%B7%20macOS%20%C2%B7%20Linux%20%C2%B7%20PWA-8598ae)

### [Try Proxion in your browser](https://cafetechne.github.io/proxion-messenger/app/)

No install. Open the app, sign in with your Solid pod, and start messaging.
Need a pod? Choose a provider whose terms allow personal data, such as
[privatedatapod.com](https://privatedatapod.com/#signup).

**Browser MVP:** rooms and join approvals, friend requests, encrypted direct
messages, attachments, voice/video calls, and drop-in room voice for up to eight
browser participants. Camera and screen sharing depend on browser support.
See [Calls](docs/CALLS.md).

**Connections:** calls and direct file transfers need networks that allow the two
devices to connect, or a relay you add in Settings. When they can't, a direct
message can send a file of up to 512 MB through your pod instead: encrypted,
readable only by the recipient, and deleted once saved. Conversation types have different
storage and interoperability limits: see the [capability matrix](docs/CAPABILITIES.md).
Deployment parity and physical iOS/macOS/provider signoff remain open; automated
remaining work that local tests cannot close is listed in [open gaps](docs/OPEN_GAPS.md).

<img src="landing/assets/screenshot-chat.png" alt="Proxion desktop: an end-to-end encrypted conversation, with rooms and contacts in the sidebar" width="800">

</div>

## What is Proxion?

Proxion is a messenger like the ones you already use, with one difference that changes
everything: your data belongs to you.

Keep room data and optional archives in your own **Solid pod**, a personal storage
space you control. Pick a pod provider, bring your own, or run one yourself.
Some direct-message history and pending files stay on your device; availability
on another device depends on the conversation and your archive settings. Your identity is created
on your device in gateway mode. Browser mode signs in through your Solid provider.

It is a real, everyday messenger: rooms and direct messages, voice and video calls with
screen sharing, files, reactions, replies, and more, on Windows, macOS, Linux, and the web.

## Get Proxion

**Start in your browser**, or use a desktop release if you need gateway-mode features.

- **Windows, macOS, or Linux:** grab the [install page](https://cafetechne.github.io/proxion-messenger/)
  or the [latest release](../../releases/latest).
- **macOS with [Homebrew](https://brew.sh):** `brew install cafeTechne/proxion/proxion`
- **In your browser:** Proxion also runs as an installable web app.
- **Phone or tablet:** open the [web app](https://cafetechne.github.io/proxion-messenger/app/) and add it to
  your home screen (Safari: Share, then Add to Home Screen; Android Chrome: Install app). On iPhone and iPad the
  home-screen install also keeps Safari from clearing your data after a week without use.

Desktop packaging is outside the current browser MVP acceptance target.
Unsigned releases may trigger operating-system prompts. Verify downloads using
[the verification guide](docs/VERIFYING.md).

## What you can do

- **Message and call.** Group rooms and private one-to-one chats, plus peer-to-peer voice
  and video calls with screen sharing where the networks allow a direct connection.
- **Send files.** Device to device, or through your pod in a direct message.
- **Keep your history.** Pod rooms use an open format that other tools can read.
  Direct messages also rely on saved device history, with optional pod archives.
  See the [current capability and storage matrix](docs/CAPABILITIES.md).
- **Truly private conversations.** Direct messages are end-to-end encrypted, and you can
  confirm you are really talking to your contact by comparing a 30-digit safety number.
  Calls are encrypted by WebRTC, and each side signs its call keys with its identity, so
  a gateway in the middle cannot listen in.
- **Invite people by WebID.** Discover shared Solid rooms and send invitations.
  Direct messages require a compatible Proxion peer.
- **Use it anywhere.** Desktop, browser, and mobile, with offline recovery where supported, in 16 selectable languages
  including Ukrainian and right-to-left Arabic. Non-English translations are drafts
  with English fallback. The UI is built to work with a screen reader and keyboard alone.

<p align="center">
  <img src="landing/assets/screenshot-mobile.png" alt="Proxion running on a phone" width="240">
</p>

## Part of the Solid ecosystem

Proxion is a good Solid citizen, not a walled garden that happens to use Solid underneath.
A room you create is written in the standard Solid chat format, so other Solid apps can
read and join it.

<img src="landing/assets/interop-sidebyside.png" alt="The same room shown side by side in Proxion and the SolidOS databrowser, with the same messages" width="900">

- **Open a Proxion room in [SolidOS](https://solidos.org)** and every message is there.
  `web/solidos-render.test.js` checks this by driving the real SolidOS databrowser
  against a live pod.
- **Find and invite people by their WebID.** Discover the chats someone hosts, or drop an
  invitation in their Solid inbox that any Solid app can read.
- **See new messages and invitations while Proxion is open.** Optional closed-app
  notifications require a running reachable gateway and working push services.
  Browser-only mode supports foreground notifications.
- **Your rooms outlive any one server.** A room's structure lives in your pod, so it can be
  rebuilt from your pod alone.

Shared rooms are open by design so other apps can read them; private direct messages are
end-to-end encrypted and deliberately readable only by the people in them. The full data
format is documented in [docs/POD_DATA_MODEL.md](docs/POD_DATA_MODEL.md), the
app-by-app compatibility picture in [docs/INTEROP.md](docs/INTEROP.md), and a
per-requirement audit against the Solid spec suite in
[docs/SOLID_COMPLIANCE.md](docs/SOLID_COMPLIANCE.md).

## Private by design

- **End-to-end encrypted** direct messages and calls, so no relay or server in the middle
  can read them.
- **Your data in your pod, in the open.** It is documented, standard data, not a locked
  blob, so any app you allow can read it and you can walk away whenever you like.
- **Verifiable, not just promised.** Every download can be checked back to this public
  source code, and thousands of automated tests run on every change.

For the details, including the call security model, the threat model, and how to verify a
download, see [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md),
[docs/CALLS.md](docs/CALLS.md), [SECURITY.md](SECURITY.md), and
[docs/VERIFYING.md](docs/VERIFYING.md).

## Contributing

Proxion is open source and contributions are genuinely welcome, from bug reports to code.
Start with [CONTRIBUTING.md](CONTRIBUTING.md). If you are here from the Solid community and
something does not interoperate the way you expect, that is exactly the kind of issue we
want to hear about.

## For developers and self-hosters

The browser app runs without a gateway; the following commands run gateway mode locally. To hack on Proxion or run your own
always-on gateway (for example to point a phone at your desktop):

```bash
pip install -e ./proxion-messenger-core[gateway]
cp .env.example .env   # optional pod credentials; leave blank for local-only
python run_gateway.py
# open https://127.0.0.1:8080 and accept the self-signed certificate once
```

Build a native installer:

```bash
pip install pyinstaller
pip install -e ./proxion-messenger-core[gateway]
python build_sidecar.py           # bundle the gateway for your platform
cd tauri-app && cargo tauri build # native installer
```

Run the tests:

```bash
pip install -e "./proxion-messenger-core[gateway,test]"
(cd proxion-messenger-core && pytest -m "not integration")   # backend; integration needs a Solid server
(cd web && npm ci && npm test)                                # frontend
```

Frontend tooling uses Node 22.12 or newer on the Node 22 release line.

**Gateway mode.** The frontend (in `web/`) is served by a small **gateway** (in
`proxion-messenger-core/`) that holds your keys, talks to your pod, and connects directly
to your contacts' gateways. On desktop the gateway is bundled inside the app and starts
with it, so you never see it or install Python. The gateway exists because Solid covers
data and identity but not live delivery, presence, or call setup, the same role a
homeserver plays for Matrix or an SMTP server plays for email. Details in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md); every
setting is in [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Review and verification

Open work that needs devices, networks or a design is in [docs/OPEN_GAPS.md](docs/OPEN_GAPS.md).
The cryptography used, and its post-quantum status, is in
[docs/CRYPTO_INVENTORY.md](docs/CRYPTO_INVENTORY.md). The earlier application review,
remediation ledger and acceptance records are kept under the git tag
`docs-archive-2026-12-13`.

For build/test commands see [web/README.md](web/README.md), and for translations
see [localization guidance](web/locales/README.md). Local automated checks do not
replace deployed, physical-device, or real-provider checks. Closed-app push is
optional for this MVP; foreground notifications are part of the supported surface.

## License

[AGPL-3.0](LICENSE). Free to use, self-host, fork, and contribute to. If you run a modified
Proxion as a service for others, you have to publish your changes. That is the point:
nobody gets to turn this back into a silo.
