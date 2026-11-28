# Round 171 — Reaction admission and deferred ownership

2026-11-27. Baseline `b19b0f1`. Complete locally.
Completed earlier rounds remain closed. The user handles pushes.

## Changes and evidence

- Sealed reaction work captures account/session, actor, socket, conversation,
  navigation revision and capability. Late results cannot send or display failure
  feedback in a replacement context. Native queue admission remains supported.
- The original context guard also reaches the secondary sealer and ratchet
  encryption. Stale work is rejected before encryption and after its completion,
  before persisting an emoji token through a replacement account's storage key.
- Thrown reaction/vote adapters become explicit failures without falling through
  to gateway writes. Refused/throwing sends report failure. Existing confirmed
  poll choices and their retry controls remain supported.
- Navigation closes the picker; account/socket/page teardown resets it. Delayed
  animation-frame focus checks its picker generation and original context.
  Closing a picker after selecting an emoji does not cancel an admitted action.
- Existing server/native/pod operations already accepted are not undone by UI
  teardown. No new message protocol, transport or limit was introduced.

Initial regression selection: **11 failures** against baseline product behavior,
`/tmp/r171-baseline.log`. Two additional token-account/pre-encryption guard cases
also failed before their repair, `/tmp/r171-token-baseline.log`. Final focused
selection: **77 passed** across reactions, room reactions and secondary encryption,
`/tmp/r171-verified-focused.log`. Coverage includes successful sealing as well as
stale account/socket/view/navigation/capability/reset results, rejected sealing,
adapter retry, send refusal, stale picker focus and wrong-account token persistence.

## Validation

- Full frontend: **2,987 passed, 64 optional skipped**, 194 passing files.
  `cd web && node node_modules/vitest/vitest.mjs run` using the session wrappers
  and local-socket permission. `/tmp/r171-verified-full-web.log`.
- Reference-controls browser journey passed, including opening a reaction picker
  and navigating to another room: the picker closes. Existing typing/edit/pin/
  bookmark failure/retry controls still pass. `/tmp/r171-reference-browser.log`.
- Real cross-gateway encrypted DM reaction, edit/reply and reload checks passed
  before the final token guard. The final post-token-guard rerun also passed, including disappearing-message
  expiry on both sides: `/tmp/r171-verified-native-browser.log`.
- Mixed browser/gateway room journeys passed independently under **WAC and ACP**,
  `/tmp/r171-pod-wac.log` and `/tmp/r171-pod-acp.log`. Both end `SMOKE PASSED`
  without uncaught page errors; expected injected-write-failure diagnostics remain
  in the logs. These exercise atomic
  poll choices, rejected vote/reaction retry, rapid emoji additions and the shared
  room edit/pin/media/membership controls rather than inferring provider behavior
  from helper tests. Together with reference controls and encrypted native DM
  reactions, **four distinct targeted browser journeys** passed.
- Repository lint, explicit changed-source/test/script lint, locale/key freshness,
  cold paths and whitespace checks pass. `/tmp/r171-lint.log`,
  `/tmp/r171-verified-lint.log`, `/tmp/r171-test-lint.log`,
  `/tmp/r171-i18n.log`, `/tmp/r171-cold.log`. Locale coverage is unchanged:
  1,234 canonical/referenced keys and the existing 15 non-English coverage warnings.
  Shell cache **v343** carries the updated modules.

## Boundaries

No backend product code changed. Full native recovery tiers and the full required
browser aggregate were not rerun; their earlier evidence remains historical.
This round's fresh acceptance is the targeted changed-flow browser selection.
Physical devices, packaged WebViews, external Solid/push services and remote
NAT/TURN remain the checks in [MVP_PLATFORM_CHECKS.md](MVP_PLATFORM_CHECKS.md).
No subsequent plans or expansions of completed rounds were added.
