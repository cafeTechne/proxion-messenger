# Round 152 — safe Forward copies

2026-11-26. Local implementation and acceptance; no push or deployment claim.

The exposed native-id/gateway-lookup mismatch and missing pod-text dispatch are
repaired. A scoped picker reads the actual authorized source before opening the
explicitly labelled destination. Text uses existing room or encrypted DM send
adapters. Private text cannot fall through to plaintext opt-in or gateway Forward.
Native file/voice copies use verified local bytes and the existing durable native
sender, with fresh id/key/IV/header. Pod-private-media forwarding retains its
existing verified copy and upload/retry behavior.

Sources must still belong to the original conversation/account; deleted,
unverified, unavailable, edited or replaced sources and stale selections are
refused. Selection locks prevent double activation. Durable admission closes the
picker as queued, without falsely reporting delivery; an admitted copy retries
independently of its original. Destination peer identity is rechecked at admission.
Native files remain limited to supported native DM destinations; shared pod-room
assets and cross-protocol asset migration are gated. No protocol limits changed.

## Evidence

- `r152-forward-confirmed.log`: real three-primary browser/gateway acceptance
  passed. Text intent-write failure admitted nothing; retry/reload delivered one
  copy. A 600 KiB file retained exact plaintext hashes with different id/key/IV/
  ciphertext; source local deletion left the copy intact. Gateway/browser restart
  with a lost full acknowledgement retained identical prepared copy state. Real
  recorded voice remained playable; later text decrypted. Confirmed ordinary
  room Forward survived reload once. Private copies avoided `forward_message`
  and native plaintext filename shortcuts.
- `r152-pod-forward-browser.log`: real Solid OIDC two-browser DM journey passed,
  including existing private file/voice Forward, failed upload/reload/exact-byte
  recovery and the new verified encrypted text-copy control.
- `r152-mixed-forward.log`: real gateway/browser pod DM journey passed in
  both directions, including encrypted text and existing file/voice Forward,
  failed admission/upload, exact retries/reload and account replacement.
- `r152-full-web-final.log`: 2,879 passed, 64 skipped, zero failures or unhandled
  errors. Includes scoped picker/adapters, account/view/source replacement,
  duplicate activation, lost acknowledgement and wrong-peer refusal tests.
- `r152-final-lint.log`: no ESLint findings. `r152-i18n.log`: passed with existing
  non-English translation coverage warnings. Generated pseudo locale and
  whitespace checks passed. Service-worker shell includes the new module (v336).

The first full unit run exposed an existing test's one-tick assumption about an
IndexedDB-backed capability request. It now waits for the actual request before
replying; no production capability or timeout behavior was weakened.

`cross-gateway` now requires the native Forward acceptance script. Pod browser
and mixed-mode DM journeys retain media-forwarding assertions and gain text-copy
coverage. Final all-group verification remains Round 155's responsibility;
physical devices, external push/providers and remote NAT are not inferred here.
