# Round 161 — Voice recording cancellation

Created 2026-11-27. Baseline `7e940d6`. Status: complete locally (2026-11-27).

## Source finding

Cancelling a pending microphone request leaves it blocking the recorder, and its late result can clear newer recording state.

## Bounded work

Detach cancelled permission requests; fence late capture errors and recording delivery feedback; cancel on account/page teardown.

## Acceptance and validation

Deferred microphone resolve/reject followed by a replacement recording, existing tap/hold and duration checks.

Record actual evidence before marking complete. No new delivery transport, limit increases, provider rollout, physical-platform certification, or expansion of closed rounds is included. Local work is authorized; the user handles pushes.

## Completion

Cancel remains available while permission is pending. Cancelled requests detach immediately; late grants release their tracks and late errors cannot overwrite a replacement recorder. Account, socket, tab and page teardown stop recording. Deferred capture regressions, synchronous failure, tap/hold/duration checks and the real browser replacement/reload journey pass.

See [the batch closeout](docs/ROUND_161_165_CLOSEOUT.md) for counts, commands, retained initial failures and platform limits.
