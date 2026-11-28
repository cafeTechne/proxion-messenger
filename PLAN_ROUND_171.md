# Round 171 — Reaction admission and deferred ownership

Created 2026-11-27. Baseline `b19b0f1`. Status: complete locally (2026-11-27).

## Source finding

DM reaction sealing resolves through the current sender without checking its
original account/socket/view. Synchronous reaction/vote adapter failures escape
menu handlers, and queued-send refusal is treated as success. Picker focus and
state also survive context changes. The secondary sealer also writes its token
through the current account key after awaiting encryption.

## Bounded work

Bind deferred reaction work and its feedback to the initiating account, socket,
view and navigation revision. Handle adapter/send failures without falling through
to another transport. Carry the current-context guard through encryption and
check it before persisting reaction tokens. Reset picker state on navigation and teardown; guard late
picker focus. Preserve supported poll choices/retry and native/pod routing.

## Acceptance

Late sealed reactions cannot send after context replacement or capability loss;
failed admission is reported once. Adapter failures remain retryable without a
gateway fallback. Closed pickers cannot steal focus. Existing native DM and pod
reaction/poll journeys continue to pass.

No new protocol, transport, limits or expansion of completed rounds is included.
Record actual results before completion. The user handles pushes.

## Completion

Implemented scoped reaction sending, failure feedback, picker cleanup and token
persistence guards. Final verification: 2,987 frontend tests passed (64 optional
skipped), plus four targeted browser journeys including encrypted DMs and separate
WAC/ACP rooms. See [the closeout](docs/ROUND_171_CLOSEOUT.md) for reproductions,
commands and remaining platform boundaries.
