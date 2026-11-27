# Rounds 166–170 closeout

2026-11-27. Baseline `c9d1561`. Five bounded repairs to existing MVP controls completed locally.
Earlier completed rounds remain closed; the user handles pushes.

## Implemented

- **166 — Pins:** thrown adapter reads show a retryable load error; thrown saves
  report failure without falling through to a gateway write. Read-access loss
  retires the panel, watch and timer and clears its rows. Unpin rejects a stale
  thread. An offline gateway panel offers Retry, and rejected/throwing mutation
  admission reports failure. Native/pod pin merging remains supported.
- **167 — Saved:** failed IndexedDB opens can be retried without clearing a newer
  account's cached open. Failed local removal retains the reference and reports
  failure, without deleting its pod mirror. Duplicate pending Remove clicks are
  ignored. A committed bookmark change still mirrors for its original account
  when the panel closes; stale UI completion remains suppressed. Sync remains
  conditional on the existing opt-in and provider availability.
- **168 — Profiles:** request revisions prevent older same-DID responses from
  replacing newer data. Account/socket/gateway changes and close invalidate reads
  and actions; live presence is re-read when metadata arrives. Close clears the
  action target and clipboard handler. Clipboard failure is handled and its
  outcome is scoped to the original profile.
- **169 — Editing:** the editor captures its original view/account/socket and
  navigation revision. Capability is rechecked on submit, deferred sealing/save
  results are guarded, cancellation retires pending work, and duplicate submit
  is refused. Failed seal or send admission leaves the editable draft available.
  Optimistic display follows successful send/queue admission. An already accepted
  gateway/native/pod operation is not claimed to be undone by closing its editor.
- **170 — Typing:** throttle and incoming state belong to their account/socket/
  view. Conversation replacement resets them; a socket-send race is best effort
  and does not throttle the next attempt. Attach is idempotent; disposal releases
  listener/sweep/throttle resources. Page restore reattaches once.

The initial focused run against baseline product code reproduced **21 failing
regressions** (`/tmp/r166-170-baseline.log`). Additional final cases cover committed
bookmark mirroring after close, pending seal coalescing, old-account adapter saves,
and offline gateway pins. The typing test harness now clears fake timers between
tests so timer ownership is measured independently.

## Validation

- Full frontend: **2,971 passed, 64 optional skipped**, 194 passing files.
  `cd web && node node_modules/vitest/vitest.mjs run`, with the session's Node
  wrapper and local-socket permission. `/tmp/r166-170-verified-full-web.log`.
- Focused pin/Saved/profile/edit/typing selection: **132 passed** before adding
  the final two offline-pin cases; both final cases also pass and are included in
  the complete suite. `/tmp/r166-170-final-focused.log`,
  `/tmp/r166-native-pins.log`.
- Required UI/cross-gateway runner: initial aggregate **20 passed, zero skipped,
  two failed**, `/tmp/r166-170-ui-cross.log`. Keep this failed invocation as-is.
  The recording fixture checked the replacement stream before acquisition;
  it now waits for that exact live stream. Its complete journey passed in
  `/tmp/r166-170-media-recheck.log`.
- Forwarding's ordinary-room pre-reload check could match the original source
  while the copy was still being admitted. Strengthened it to require the
  destination view, fresh message ID and non-pending copy before reload, retaining
  the reload uniqueness/ID and all private-media crypto assertions.
  The first standalone recheck failed earlier at private text selection
  (`/tmp/r166-170-forward-recheck.log`). The helper could press Enter before
  the modal's animation-frame initial focus completed, activating Close instead
  of the selected destination. It now waits for focus inside the picker before
  selecting a target. No forwarding product code, limits or crypto checks changed.
  Final full forwarding recheck passed (`/tmp/r166-170-forward-final.log`),
  including private text, fresh file crypto, lost-ACK restart recovery, playable
  voice and the fresh ordinary-room copy surviving reload exactly once.
  Together the aggregate and corrected rechecks cover **22 unique required UI/
  cross-gateway cases**. The two additional WAC/ACP room journeys below bring
  coverage to **24 distinct browser cases**. Failed invocations remain failures;
  passing individual rechecks are not presented as a new passing aggregate.
- The new required `smoke_reference_controls.mjs` uses the real UI, gateway and
  IndexedDB: rapid typing across rooms, message edit, pin/unpin, failed bookmark
  removal followed by retry, and editor navigation teardown. It passed initially
  and after final pin changes (`/tmp/r166-170-reference-final.log`).
- Mixed browser/gateway room journeys passed separately under **WAC and ACP**:
  `/tmp/r166-170-pod-wac.log`, `/tmp/r166-170-pod-acp.log`. Both cover failed edit
  retry, old-history pin Jump, pin changes after edit/withdrawal/reload, reactions,
  polls, attachments, membership removal and room deletion. Injected-failure
  diagnostics are expected; both finish `SMOKE PASSED` without uncaught page errors.
- Repository lint, explicit changed-source/test/script lint, locale/key check,
  cold-path gate and whitespace checks pass. Logs: `/tmp/r166-170-lint.log`,
  `/tmp/r166-170-verified-lint.log`, `/tmp/r166-170-i18n.log`,
  `/tmp/r166-170-cold.log`. Locale coverage remains 1,234 canonical/referenced keys
  with the existing 15 non-English coverage warnings. No keys were added.
  Shell cache **v342** ships these changes together.

## Limits

No backend product code changed; the previous batch's full backend result is
historical, not a new run. Full native recovery tiers and external providers were
not rerun. Bookmark mirror failure remains best effort under the existing sync
policy; this round prevents false deletion after failed local persistence rather
than introducing a new distributed bookmark protocol.

Physical devices, external Solid/push services, packaged WebViews and remote
NAT/TURN remain the unverified platform checks in
[MVP_PLATFORM_CHECKS.md](MVP_PLATFORM_CHECKS.md). Local browser/fault-injection
checks do not certify those environments. No subsequent rounds were added.
