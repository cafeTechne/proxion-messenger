# Handoff

Current state of the `feature/browser-dm-direct-default` branch. Start here when
resuming. History lives in git (`git log`), and earlier acceptance records under
the tag `docs-archive-2026-12-13`.

## Branch

- `main` and the latest release (v0.2.6) hold none of the direct-file default,
  post-quantum or room encryption work. The branch is ahead of `origin`; nothing
  is merged or deployed. Pages deploys from `main` only after CI passes.

## What the branch does

- **Files go direct.** DM, Solid room and desktop files travel device to device
  over WebRTC. Pods and gateways carry only bounded metadata, never file bytes.
  Inline tier up to 2 MiB (protocol v1-v3); v4 streaming up to 2 TiB on
  disk-backed sinks (OPFS worker writing in place, save-picker handles, or the
  gateway `stream_sink_*` / `stream_source_*` commands). Resume after reload
  restarts from the last verified block. Details: [DIRECT_FILE_PROTOCOL.md](DIRECT_FILE_PROTOCOL.md),
  [DIRECT_FILE_RECOVERY.md](DIRECT_FILE_RECOVERY.md), [DIRECT_FILE_UI.md](DIRECT_FILE_UI.md).
- **Build switch.** Unset or `PROXION_DIRECT_FILES=1` selects direct; `0` pauses
  new outgoing offers (incoming offers, downloads and saves keep working).
  `build-info.json` records the policy, mode and asset hashes.
- **Post-quantum.** `MLKEM1024-P384` (ML-KEM-1024 + P-384, 1665 B) protects
  direct-file channels, pod and native DM handshakes and ratchet steps (`e2e_v: 2`
  with `HKDF-SHA-384`), room keys, device keys, gateway sealed relay, and call-inbox
  drops; `ML-DSA-87` signs pod DM envelopes, device certs, and room keyrings next
  to Ed25519. See [CRYPTO_INVENTORY.md](CRYPTO_INVENTORY.md).
- **Rooms are end to end encrypted by default** (Solid and native gateway rooms),
  the host choosing history for late joiners. Files, voice messages, scheduling
  and forwarding are off in encrypted native rooms for now. See [ROOM_E2E.md](ROOM_E2E.md).
- **Calls.** Signals stored on pods are sealed to the recipient. See [CALLS.md](CALLS.md).
- **Privacy defaults.** No Google STUN (the gateway answers STUN), a relay-only
  option hides the IP from contacts, photo location metadata is stripped,
  gateway logs keep identities and addresses out.
- **App lock (in progress).** Vault and controller exist (`applock-vault.js`,
  `applock.js`); nothing is shown in the UI until stored data is sealed.

## Invariants

- Shell cache is `proxion-shell-v451`; bump once per asset batch with
  `web/sw-cache.test.js`. New runtime modules go into the `sw.js` shell list.
- Gateway store schema version 75; never reuse a migration number.
- Exactly three smokes keep legacy behaviour on purpose: `smoke_web_dm.mjs`,
  `smoke_cross_mode_dm.mjs`, `smoke_direct_file_dm.mjs` (labelled `legacy-fixture`).
- Smokes that test plain-room features untick room encryption before creating rooms.

## Commands

From `web`: `npm test`, `npm run lint`, `npm run check:i18n`, `npm run smoke:ci`,
`node scripts/run-smokes.mjs pod-session`. From `proxion-messenger-core`:
`pytest -m "not integration"`. Browser smokes need `PROXION_CHROME`,
`PROXION_CSS_EXECUTABLE` and `PROXION_SMOKE_REQUIRED=1`; variants
`PROXION_CSS_ACP=1`, `PROXION_DIRECT_FILE_MOBILE=1`,
`PROXION_DIRECT_FILE_FIREFOX=<path>`. Use only throwaway local Solid accounts.

## Open

Device, network and release checks are in [OPEN_GAPS.md](OPEN_GAPS.md). Product
work still open: app lock UI and sealed storage, CNSA 2.0 key sizes
(ML-KEM-1024, ML-DSA-87), linked-device safety, post-quantum native gateway DMs,
direct files for native rooms.
