# Round 177 — Shared-dialog completion

2026-11-27. Autonomous follow-up authorized by the user; manual rounds 174–176
remain deferred and are not passed by this work.

## Scope

Replacing a prompt must cancel/settle the previous caller. Confirm and prompt callbacks must complete once; delayed focus must not target a closed dialog.

## Completion

- [x] Reproduce or inspect the concrete failure and retain evidence.
- [x] Implement the bounded fix without adding new product features.
- [x] Verify meaningful regressions and record results.

Product changes supersede the round-173 frozen candidate; final release requires
software acceptance on the new candidate and the deferred manual evidence.

Completed locally. See [batch closeout](docs/ROUND_177_181_CLOSEOUT.md).
