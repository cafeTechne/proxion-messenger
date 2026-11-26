# Round 154 — account-bound notification navigation

2026-11-26. Implemented and verified locally; external Web Push and physical OS
notification activation remain separate platform checks.

The worker selects an exact app entry (`scope/` or `scope/index.html`) on the
registration's origin, rather than any URL containing its origin. Cold links use
the actual registration scope. Landing pages, sibling apps and deceptive origins
cannot receive the navigation reference.

Push navigation is now bound to a SHA-256 tag of the stored subscription owner.
The gateway computes it from its actual recipient; callers cannot reuse an
arbitrary supplied tag. No raw recipient WebID or message content is added.
The client waits for the matching authenticated account and listed conversation,
with a five-minute lifetime and explicit wrong-account/expired outcome. Legacy
unbound links lead to review, never arbitrary thread selection. Handled/malformed
URL intents are consumed immediately, preserving unrelated parameters. Repeated
notification ids, logout/session loss and stale async callbacks cannot replay work.
Invites and missed calls without a thread direct the user to review rather than
inventing a conversation or starting a call.

Settings distinguish permission, attempted subscription and a matching current
gateway acknowledgement. Only the acknowledged endpoint/key snapshot on the
current connection is labelled registered. The browser-only connection is labelled
foreground-only; a public hostname alone no longer says background delivery is on.

## Evidence

- `r154-browser-final.log`: actual registered worker and app passed warm client
  selection, cold URL consumption/reload and wrong-account refusal at root scope.
- `r154-subpath-denied-browser.log`: the actual worker and app passed the same
  checks behind `/chat/`, with an unrelated same-origin page, explicit denied
  notification permission and room/sidebar delivery delayed 12 seconds. This
  exceeds the old approximately ten-second expiry; the intended room still opens.
  The disposable gateway explicitly authorizes only its test proxy origin.
- `r154-final-focused.log`: 59 passed, covering worker selection, scope/cold URL,
  slow auth/sidebar, account changes, expiry, duplicate intents, invite/call review,
  registration acknowledgement and preserved runner classifications.
- `r154-full-web.log`: 2,888 passed, 64 optional tests skipped. The subsequent two
  additional invite/missed-call intent cases passed in the focused result above.
- `r154-backend-final.log`: 38 passed for push recipient/missed-call privacy,
  registration, expiry, mute and bridge safeguards; two pre-existing AsyncMock
  warnings. Full backend verification is also running for final signoff.
- ESLint and whitespace checks passed; locale check passed with existing
  non-English coverage warnings. Shell cache v337 includes the navigation module.

The browser harness injects a worker click-handler call and exercises real
WindowClients/postMessage and app navigation. Chromium correctly refuses focus()
without trusted OS activation; the harness records that restriction and validates
selection/navigation separately. It does not count injected clicks as physical
notification focus or external provider delivery. Cold URL handling is exercised
by browser navigation, not a fabricated claim that a synthetic event can open an
OS window. Required UI runner coverage now includes this browser journey.
