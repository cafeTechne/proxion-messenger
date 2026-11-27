# Rounds 161–165 closeout

2026-11-27. Baseline `7e940d6`. Five bounded repairs completed locally;
the user handles pushes. Earlier rounds remain closed.

## Implemented and reproduced

- **161 — Recording cancellation:** pending permission requests no longer block
  replacement recordings. Cancel is visible during permission startup. Late
  grants stop their own tracks, late failures cannot overwrite newer state,
  and account/socket/tab/page teardown cancels transient recording work.
  Delivery failure feedback remains bound to its original conversation.
- **162 — Screen-share admission:** no success UI or peer announcement until
  sender replacement succeeds. Partial admission restores prior tracks where
  possible and stops the failed capture. An old ended callback cannot stop a
  newer share; group participant departure does not prevent normal share end.
  Rollback after an RTC sender failure is best effort, with a failure toast.
- **163 — Scheduling:** unique request IDs distinguish same-time retries.
  Gateway success and handler rejection echo the ID; legacy requests without
  one retain their previous response shape. Account/socket replacement resets
  pending state, and an old reply cannot clear another draft. Scheduling jobs
  already accepted by the server are not cancelled or automatically resubmitted.
- **164 — Legacy file transfer:** account-scoped outgoing records, owned offer
  timers, explicit failed-send handling, and reset settlement for offer, chunk
  and receipt waits. Late incoming persistence cannot render or acknowledge a
  reset transfer. Native durable media, prepared sources and limits are unchanged.
- **165 — Account data:** repaired ticket pruning of three-field entries while
  retaining legacy pairs. Import/export now share a correlated, single-operation
  controller. Tickets time out after five seconds with an explicit failure;
  there is no ticketless fallback. Gateway, account, socket and headers are
  captured before awaits; stale file, HTTP, blob and JSON results cannot trigger
  new requests, downloads or completion feedback in a replacement account.
  A server import already in progress remains bound to its original ticket;
  client reset does not claim to undo an accepted server mutation.

Six regression cases fail against baseline frontend module copies, including
cancelled capture replacement, partial sender admission, old ended callbacks,
same-time scheduling acknowledgements and stale file acceptance. The baseline
second outstanding ticket request separately reproduces `ValueError: too many
values to unpack (expected 2)`. Evidence: `/tmp/r161-165-baseline-repro.log` and
`/tmp/r165-ticket-baseline-repro.log`. Temporary baseline files were removed.
New account-controller coverage verifies the formerly unscoped host flow without
claiming a new module existed in the baseline.

## Validation

Commands use the session's Node/Python wrappers, Chromium and disposable local
gateways. Logs below are local session artifacts, not committed fixtures.

- `cd web && node node_modules/vitest/vitest.mjs run`: **2,945 passed,
  64 optional skipped**, 194 passing files. `/tmp/r161-165-verified-full-web.log`.
- `cd proxion-messenger-core && python -m pytest -q`: **4,931 passed,
  15 skipped**, 222 warnings. `/tmp/r161-165-full-backend.log`.
- Focused frontend lifecycle selection: **137 passed** across seven matching
  files. `/tmp/r161-165-final-focused.log`.
- Focused gateway scheduling/ticket/export roundtrip selection: **17 passed**.
  `/tmp/r161-165-backend-focused.log`.
- Required `node scripts/run-smokes.mjs ui cross-gateway`: initial aggregate
  **19 passed, zero skipped, two failed** in `/tmp/r161-165-browser.log`.
  Both failures were fixture errors: the export schema uses `scheduled`, not
  `scheduled_messages`; and the media helper attempted to open a room before
  its sidebar row rendered after reload. Corrected the schema assertion and
  added an exact-row wait, retaining the message/content and history assertions.
- Both affected journeys then passed independently:
  `/tmp/r161-165-journey-recheck.log` and
  `/tmp/r161-165-media-recheck.log`. Final visible recording Cancel/replacement
  and file/voice reload behavior also passed in
  `/tmp/r161-165-verified-media-browser.log`. This covers **21 unique required
  UI/cross-gateway cases across the aggregate and rechecks**. The failed initial
  aggregate is retained and is not relabelled a successful invocation.
- The call journey in the aggregate includes an injected rejected screen sender,
  stopped capture, no false sharing state, and subsequent normal sharing and
  bidirectional call controls. The expanded UI journey confirms a correlated
  scheduled draft clears, its content appears in the exported blob, and a
  ticketed import completes. Export observes the actual browser blob; import
  supplies the selected test file to the existing change handler. These checks
  do not certify an OS download dialog or file-picker confirmation workflow.
- Repository lint, explicit changed-source/test/script lint, locale/key checks,
  cold-path gate and `git diff --check` pass. Explicit lint output:
  `/tmp/r161-165-verified-lint.log`. Locale check: 1,234 canonical/referenced keys,
  with the existing 15 non-English coverage warnings. No locale keys changed.
  Shell cache **v341** includes the new controller.

## Deployment and remaining boundaries

Deploy the updated frontend and gateway together and restart the gateway. The
new client requires request IDs echoed by the matching server for scheduling
and account tickets; an older gateway yields an unconfirmed operation rather
than a guessed acknowledgement or account-wide fallback.

Physical microphones/cameras, external Solid and push providers, packaged
WebViews, trusted OS focus/download behavior and remote NAT/TURN remain the
unverified platform checks in [MVP_PLATFORM_CHECKS.md](MVP_PLATFORM_CHECKS.md).
Fake browser capture and injected faults do not certify those environments.
Pod/WAC/ACP and full native recovery tiers were not rerun in this batch; their
previous recorded evidence remains historical. No new rounds or scope were
added to the completed plans.
