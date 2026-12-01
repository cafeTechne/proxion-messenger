# REV-23: Presence publication state survives account changes

Status: completed_local. Created from follow-up inspection after inbox backlog tests.
Order: 35. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Publish the presence access policy for the current account and pod, retry failed
publication, and prevent late requests from another account latching success.

## Starting point

`createPodIo` stores presence publication in a single `_presenceAclWritten`
boolean. A new pod can inherit the old pod's successful publication state and
skip its policy write, leaving contacts unable to read the new heartbeat.

## Steps

- [x] Reproduce account/pod replacement and delayed completion cases.
- [x] Bind successful publication to the current owner and check async ownership.
- [x] Verify failed publication retries and ordinary heartbeat reuse.
- [x] Run focused and affected provider/browser checks.
- [x] Record results and commit before advancing.

## Checkpoint protocol

Record current action before each substantive step. Keep local fixtures separate
from production provider/device acceptance. Do not reset identity or message state
to obtain a passing test.

## Execution record

## Verified behavior

Nine initial unit cases failed, and anonymous reads of the replacement account's
heartbeat returned HTTP 401 under both WAC and ACP. The heartbeat write itself
had reported success because the old account's publication flag skipped policy
creation on the replacement pod.

Publication success is now keyed to the WebID and presence resource. Ownership
is checked after heartbeat storage, policy discovery and policy storage. A late
old response cannot suppress publication for the current account. Failed policy
writes remain retryable, and ordinary subsequent heartbeats reuse a successful
policy for their current owner.

Focused tests cover account changes, pod relocation with the same WebID,
different WebIDs sharing a pod root, failed publication and delayed completions.
The live integration command includes two-account public-read checks under both
access models.

Execution events below are the durable resume log. External evidence remains separate.

- 2026-12-01T02:24:09.129746+00:00: start: Reproduce cached presence-policy publication across WAC/ACP account and pod replacements, including old requests completing late.

- 2026-12-01T02:26:19.528206+00:00: action: Nine focused cases and both real WAC/ACP account-replacement cases failed before the fix. The new heartbeat is saved but publicly unreadable (HTTP 401). Scope publication success by WebID/resource and check ownership after heartbeat, policy discovery and policy write awaits.

- 2026-12-01T02:29:42.478097+00:00: verify: Confirmed nine unit failures and two live HTTP 401 visibility failures before the fix. Presence publication success is now keyed to WebID and resource, with ownership checks after all async stages. 90 focused tests passed, including new-root/same-WebID, shared-root/new-WebID, failed-policy retry and late old completion. All 20 live Solid integration tests passed, including WAC/ACP public reads after account replacement and backlog recovery. Full frontend: 3322 passed, 68 optional skips. Lint/i18n/build passed. Broader browser regressions continue; one unrelated room member-profile smoke failure is retained for separate triage. Evidence: artifacts/remediation/REV-23/.

- 2026-12-01T02:29:44.680596+00:00: commit: 9003b2ed609012cf6cf17830277fc1fada57f1e4

- 2026-12-01T17:30:46.672518+00:00: final_acceptance: Cumulative follow-up acceptance: 3337 frontend tests passed (68 optional skips), all 20 live WAC/ACP integration cases passed, and all 42 required browser cases have passing results after the recorded room-profile follow-up. Current Firefox HTTPS journey also passed. Initial failure retained; source-window and external limits are recorded in docs/acceptance/functional-followup-833d1a6.json.
