# Round 178 — Poll composer lifecycle

2026-11-27. Autonomous follow-up authorized by the user; manual rounds 174–176
remain deferred and are not passed by this work.

## Scope

Cancel/close must invalidate a poll submission; view/account teardown closes polls and composer popups. A successful synchronous send must not allow a second stale submit.

## Completion

- [x] Reproduce or inspect the concrete failure and retain evidence.
- [x] Implement the bounded fix without adding new product features.
- [x] Verify meaningful regressions and record results.

Product changes supersede the round-173 frozen candidate; final release requires
software acceptance on the new candidate and the deferred manual evidence.

Completed locally. See [batch closeout](docs/ROUND_177_181_CLOSEOUT.md).
