# Cleanup, Ukrainian localization and rounds 237–246

2026-11-28 (America/Detroit). **Complete locally.** Tested product candidate:
`cea839330742d2817ca89922d271f57e35981096`, service-worker cache **v355**.

## Requested housekeeping

Removed 100 old root plans (81 tracked and 19 ignored) and eight historical
planning indexes. Only plans 237–246 remain at the root. Existing closeouts and
acceptance records remain; tracked historical plans remain in Git history.
Russian app/README translations and navigation were removed. Ukrainian now covers
all **1,234 canonical strings**, plus **16 plural forms** (1,250 strings total).
Placeholders match English. The locale remains marked **draft**, pending native
language review. The main README now explains browser sign-in, feature/storage
boundaries, draft languages and deferred deployment/device/provider signoff;
unsupported certification/desktop-signoff implications were removed.

## Implemented rounds

- **237:** Retired/unknown saved locales fall back to supported browser languages
  then English; Ukrainian regional/case variants resolve to `uk`. No missing
  Russian pack is requested. Pseudo-locales remain explicit-only.
- **238:** Ukrainian `one`, `few`, `many`, `other` forms cover votes, messages,
  members, unread counts, expiry and sessions; full placeholder/key parity checked.
- **239:** Failed or silently discarded language writes do not reload or publish
  a change. The picker returns to the working language and reports failure.
- **240:** Owned inert markers are released from detached modal siblings so
  removed/reattached content remains usable. Pre-existing inert state is preserved.
- **241:** Escape ignores hidden/detached dialogs and unusable cancel controls.
- **242:** Reopening a menu finishes its prior owner; a replacement opened by a
  close callback remains owned. Root context-target and expanded-state handling
  prevents old cleanup from clearing the new message menu.
- **243:** Canvas failure still pauses visible GIF motion using a hidden fallback;
  Play restores the original visibility and source.
- **244:** Invalid/unbounded resize dimensions fail promptly; valid plans are
  bounded by the existing media dimension limit.
- **245:** Empty/invalid autocomplete selection clears stale active-descendant
  state so assistive technology does not reference a removed option.
- **246:** Full frozen-candidate acceptance, the observed poll-focus race repair,
  and current evidence/handoff records. Deferred autofocus retains user-selected
  live controls instead of redirecting typed text.

## Verification

Retained reproductions: **17 original failing unit cases**, **four standalone
original-source UI failures**, and isolated resize probes (Infinity did not finish
within one second and was killed; `1e100` produced 975 entries). There are **29 new
frontend tests**, with **120 focused passes**. The initial locale check found 11
punctuation-style violations; those were corrected and its failed log retained.
One original-source reproduction required permitted subprocess access after a
sandbox blocked its read-only child `git show`; both attempts remain recorded.

Chromium preflight and final Linux Firefox verify actual Ukrainian selection,
reload persistence, translated labels, plural forms and removal of the Russian
asset. They also cover detached inert state, invisible-dialog dismissal, reversible
motion fallback and all prior reference-control assertions. The intermediate
cleanup commit `3282058` (v353) was never accepted. Candidate `66cf7bd` (v354)
completed immutable execution with 40/41 required passes and one ACP poll failure:
typing intended for an option was redirected into the question. A deterministic
browser probe reproduced deferred autofocus overriding the selected control.
The repair preserves an already-focused live modal control; its Chromium probe
and final Firefox journey pass. Poll assertions and budgets were not weakened.
The failed 66cf7bd record/archive remain retained, and its archive is embedded in
this candidate's evidence. Only the new v355 candidate's fresh full run can pass
acceptance; no original failure is relabeled.

Full frontend: **3161 passed, 64 optional skips**. Full backend:
**4942 passed, 15 optional skips, 224 warnings**. Required browser cases:
**41/41 effective passes**, zero required skips. All 41 required cases passed their first invocations on this repaired candidate.
All three native tier pass markers are present. Lint, i18n, cold paths, whitespace
and static build passed. The other 14 draft locales retain their existing missing-key
warnings; Ukrainian has none. Linux Firefox is one supplemental journey, not all
41 cases in Firefox or physical-platform certification.

| Required group | Result | Elapsed |
| --- | --- | --- |
| ui | passed | 102.2 s |
| cross-gateway | passed | 198.4 s |
| native-references | passed | 490.63 s |
| native-transfers | passed | 333.51 s |
| native-combined | passed | 720.69 s |
| pod-required | passed | 406.62 s |
| pod-acp | passed | 477.01 s |
| pod-session | passed | 177.12 s |

Machine record: [MVP_cea8393.json](acceptance/MVP_cea8393.json). Raw evidence:
`artifacts/mvp-rc-cea8393.tar.gz` (143714 bytes), SHA-256
`7f4d9fad8a244130e37757d0cb2eefa7a7ece59b9c977d3a4fc7f0d5858867f2`. The archive is ignored by git; retain separately.
Product source trees remained unchanged throughout acceptance.

## Deferred signoff

No push/deployment, public URL parity, real-account two-person interaction,
solidcommunity.net authentication or physical iOS/macOS signoff was performed.
These checks remain deferred; overall MVP release signoff remains open.
Closed-app push remains optional. This batch ends at round 246.
