# Round 155 implementation checkpoint

2026-11-26. In progress: call repairs are verified; final required browser groups
are running. This checkpoint is not final MVP signoff.

Real browser fault injection reproduced live capture tracks after cancelling a
pending preview, and after hanging up while camera/screen acquisition was pending.
The screen path also raised an unhandled replaceTrack rejection on a closed peer
connection. Generation/account/call guards now stop late streams and ignore stale
UI continuations; stopped screen restoration handles asynchronous rejection.

`r155-call-preview-confirmed.log` and `r155-capture-hangup-repro.log` retain the
failing evidence. `r155-capture-hangup-fixed.log` passed microphone denial,
missing/busy device, delayed preview cancellation, actual bidirectional remote
video/verified identity, mute/camera controls, explicit and track-ended screen
stop, delayed camera/screen hangup cleanup, peer reload/disconnect, decline,
cancellation, redial and existing rate-limit feedback. Fake capture devices do
not prove physical camera/microphone, remote NAT or OS permission behavior.

`r155-final-full-web.log`: 2,894 passed, 64 skipped. `r154-full-backend.log`:
4,929 passed, 15 skipped (no backend product changes since that run). ESLint and
cold-path/whitespace checks passed. Cache v338 includes the call fixes. Required
pod-session coverage now also runs the existing real cross-mode call journey.

Final groups retain their per-child logs in `/tmp/r155-{ui-cross,native,pod}-logs`.
All eight required groups must finish before closing the round. No skipped
required child may count as a pass. Local verification does not certify remote
CI, deployment, physical notification activation or packaged desktop platforms.
