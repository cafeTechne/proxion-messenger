# Round 173 — Frozen-candidate acceptance

2026-11-27 (America/Detroit; artifact timestamps are UTC). **Complete locally.**
Candidate: `269073d8a2dd85087e3005d832605072b34b07d8`, shell cache **v344**.
Source and tests remained unchanged during acceptance. Later documentation-only
commits record these results without claiming a new product revision was tested.

## Permanent evidence

[Acceptance manifest](acceptance/MVP_269073d.json) records the candidate, source-tree
identities, lock/config hashes, exact commands, clean starting worktree, versions,
per-check times/exits, all required cases, original failures, recheck and log hashes.
Raw logs, per-child phase records and batch metadata are in the ignored workspace
folder `artifacts/mvp-rc-269073d/`.

[Download the evidence archive](../artifacts/mvp-rc-269073d.tar.gz) and retain it
separately from git. Its SHA-256 and size are recorded in the permanent manifest;
it contains logs/metadata and runner commands, excluding the bulky static build.
The static build itself remains under `artifacts/mvp-rc-269073d/static-app/`.

## Software checks

- Frontend: **3,002 passed, 64 optional skipped**, 195 passing files.
- Backend: **4,931 passed, 15 optional skipped**, 222 warnings recorded.
- Repository lint, generated locale/key checks, cold paths, whitespace and static
  browser build all passed. Locale coverage is unchanged: 1,234 canonical/referenced
  keys with 15 existing non-English coverage warnings.
- Optional frontend skips require opt-in live Solid/solidos integration contexts.
  Backend skips: 13 Python CSS/Docker integration-fixture cases, one unavailable
  live JSS case and one optional MCP-dependency collection skip. These remain
  skips; actual required local CSS browser groups below ran separately.
- Environment: Linux, Python 3.12.16, Node v24.22.1, Chromium 158.0.8127.36,
  CSS 7.3.0. Other browser/OS/provider environments are not certified by this run.

## All required browser cases, one frozen candidate

| Required group | Original invocation | Time |
| --- | --- | --- |
| UI | 15 passed, zero skipped/failed | 110 s |
| Cross-gateway | 7 passed, zero skipped/failed | 204 s |
| Native references | Passed with exact tier completion marker | 494 s |
| Native transfers | Passed with exact tier completion marker | 348 s |
| Native combined | Passed with exact tier completion marker | 736 s |
| WAC pod-required | **5 passed, zero skipped, 1 failed**; unchanged failed case subsequently passed | 382 s + 274 s recheck |
| ACP | 5 passed, zero skipped/failed | 485 s |
| Pod session | 5 passed, zero skipped/failed | 195 s |

There is passing evidence for **41/41 required case entries**, zero required skips,
and all three native tier markers. Native recovery includes original limits,
maximum-size transfers, exact ciphertext/headers, recipient decline, history and
lost-ACK/restart recovery, native GIF, reference actions and revocation. Assertions,
limits, budgets and candidate source were not changed to obtain acceptance.

### Retained initial failure

The original WAC mixed-room child failed during a rejoin request with a logged
**502 / RemoteProtocolError** on the pod-bridge PUT. Its peer UI reported inability
to reach the owner's pod and the owner had no request to approve. The original
WAC aggregate remains **5 passed / 1 failed**, and its parent batch exit remains 1.
This is not relabelled a successful aggregate or proof of the underlying network
cause.

One exact, unchanged WAC child recheck passed the entire journey, including both
rejoin/deletion directions. Its record is `wac-recheck.json` and its phase log is
`children-wac-recheck/smoke_cross_mode_rooms.mjs.log`. The manifest retains the
initial failed result beside the passing recheck. The other five WAC cases and
all other required groups passed their original invocations. Thus local acceptance
means complete passing case evidence on the frozen candidate, not a claim that
every original process returned zero or that external providers cannot fail.

## Supplemental Linux Firefox check

Firefox 160.0.1 passed the existing reference-controls journey against a real local
gateway, covering typing switches, edit, pins, bookmark failure/retry, GIF
save/send/remove, emoji Cancel/upload/delete and cancelled/normal meme encoding.
This is one supplemental check, separate from the 41 required case entries.
The BiDi fixture uses a WebSocket observation hook in place of Chromium CDP, and
seeds browser storage only on HTTP(S) documents: Firefox also runs preload scripts
on its opaque blank startup page, where storage access raised SecurityError.
Initial diagnostic failures and the final passing log are retained. Application
source and control assertions were unchanged; page errors remain fatal. This
headless Linux check does not certify physical iOS/macOS or provider sign-in.

## Remaining release boundaries

Round 172 and local round 173 are complete. **Final MVP signoff is not complete.**
The user requires Firefox on iOS, macOS and Linux, using Solid Community
(https://solidcommunity.net/). Public OIDC discovery returned HTTP 200; actual
provider sign-in remains untested. Physical devices, browser/OS versions, remote
networks, notification activation and the real two-person journey remain rounds
174–175. Closed-app push is optional; foreground/in-app notifications are required.
Remote CI/deployment success is not inferred from these local jobs.

A fresh read-only probe of the supplied public URL still reports worker **v334**;
worker/main/GIF/meme/emoji fingerprints do not match this candidate. The deployed
commit is not identified. No push, deployment, authentication or production
messages were performed. Use [the deployment handoff](ROUND_174_HANDOFF.md),
[physical handoff](ROUND_175_HANDOFF.md), [manual checklist](MVP_FINISH_LINE_CHECKLIST.md)
and [readiness record](ROUND_176_READINESS.md). No later rounds were added.
