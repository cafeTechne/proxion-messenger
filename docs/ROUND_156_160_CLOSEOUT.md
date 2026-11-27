# Rounds 156–160 closeout

Complete locally, 2026-11-27. Baseline `655d913`; planning commit `7a83420`.
The five requested plans remain bounded; rounds 130–155 were not reopened.
No push or deployment was performed.

## 156 — Microphone startup and teardown

Microphone requests coalesce within an account/session and stop late tracks after
hangup or credential replacement. Stale ICE discovery, SDP/signing/identity
continuations, group startup and former answers cannot overwrite a newer call.
The original destination also owns buffered ICE. Pending callers have an End
control; microphone denial is retried on a new call rather than poisoning it.
A replaced-account startup/timeout retires locally without signalling the former
peer through new credentials.

Evidence: `r156-repro.log` reproduced late startup against a cleared peer
connection; `r156-credential-repro.log` and
`r156-microphone-retry-repro.log` retain additional failures. Fixed cases pass in
`r156-160-verified-full-web.log` (66 voice tests) and the final actual browser
call journey `r156-158-verified-browser.log`. Delayed ICE, coalescing, group leave,
original routing and newer-request preservation are also covered by regressions.

## 157 — Camera transition ordering

Camera-off updates the actual UI state immediately and checks its generation
again after sender replacement. A former disable cannot turn off a replacement
call's camera; a late rejected acquisition cannot toast into that replacement.
Successful camera controls, caps and track cleanup remain unchanged.

Evidence: `r157-baseline-repro.log` ran corrected replacement-call fixtures
against the baseline toggle implementation and failed both regressions. The
current tests and actual camera/media/control browser checks pass.

## 158 — Preview device readiness

Join stays disabled until current capture is ready and becomes disabled on close
or another device acquisition. Device enumeration and focus are bound to the
preview epoch, account and view. A failed preview remains explicit and retryable
through device selection or cancel/reopen; it cannot silently place a call.

Evidence: all three baseline adapter regressions failed in
`r158-repro-2.log`. `call-preview.test.js` executes the actual preview functions
from main.js. The final browser journey holds enumeration across cancel/reopen,
checks real selectors, rejects stale options, verifies disabled Join during
capture and confirms failure does not ring the peer. Normal signed video entry
and redial still pass.

## 159 — Notification completion outcomes

Expiry is rechecked after account-tag hashing. Invalid destination/alias objects
and a refused conversation open have an explicit unavailable result. The host
reports success only when the selected view actually matches the destination.
Warm/cold scope, slow readiness, existing contact aliases and account isolation
remain intact.

Evidence: three baseline failures in `r159-repro.log`; 11 passing intent tests
in the final suite. Required actual worker/subpath/cold/peer navigation passes in
`r156-160-ui-cross.log`.

## 160 — Silent-watcher DM reconciliation

An active DM reader independently reconciles every 15 seconds through the
existing serialized durable reader. Repeated startup does not duplicate timers;
stop/account/session replacement retires them. Missed notifications and an
unchanged inbox after a failed DELETE no longer require a new event or reload.
History/receipt/decrypt deduplication and sibling-device rules are retained.
This is best-effort active-client recovery, not a guarantee of background OS
execution, provider availability or closed-app push.

Evidence: baseline silent-watcher tests fail in `r160-repro-2.log`; 46 WebDM
tests pass. Actual WAC and ACP mixed-mode browser journeys suppress the DM watch
and reject the first acknowledgement, then receive and delete the message via
automatic reconciliation without drain hooks. Both keep one readable copy and
retain all existing account, file/voice, Forward and block/takeover assertions:
`r160-browser-wac.log` and `r160-browser-acp-recheck.log`.
The earlier round-155 intermittent ACP cleanup cause was not established; this
round demonstrates the separate silent-watcher recovery case directly.

## Batch validation and initial failure

- Full frontend: **2,915 passed, 64 optional tests skipped** in
  `r156-160-verified-full-web.log`.
- UI/cross-gateway required runner: **21 passed, zero skipped/failed**.
- Pod session/account/cross-mode-call/browser-DM required runner:
  **5 passed, zero skipped/failed**.
- Four additional required ACP cases passed in `r156-160-acp.log`. Its DM child
  initially failed because the Forward fixture clicked before the original
  history message rendered after navigation. The helper now brings the receiver
  forward and waits for that exact visible source; ids, expected bytes, delivery
  assertions and budgets were not changed. The full affected ACP DM journey
  passed in `r160-browser-acp-recheck.log`. The original **4 passed / 1 failed**
  aggregate is retained and is not relabelled a successful invocation.
- This covers **31 unique required browser cases**, plus the WAC mixed-mode DM
  journey, with the ACP source-render race fixed and rechecked. The final call
  implementation also passed a standalone browser rerun.
- Repository lint, explicit changed-test/script lint, generated locale/key
  checks, cold-path gate and whitespace checks passed. Existing non-English
  locale-coverage warnings remain. Shell cache v340 ships the changes together.

No backend product or native recovery/crypto adapter changed. Their prior full
backend/native-tier evidence remains historical; it was not presented as a new
run in this batch. Real physical devices, external providers/push, packaged
WebViews and remote NAT/TURN remain the separate unverified checks documented
in `MVP_PLATFORM_CHECKS.md`. Fake capture and injected browser faults do not
certify those environments.
