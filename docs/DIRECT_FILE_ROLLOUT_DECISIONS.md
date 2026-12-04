# Direct-file default rollout decisions

Baseline: `ba79207`, pushed December 3, 2026. This document records current
decisions; earlier acceptance records remain historical evidence.

## Decision log

| ID | Decision | Reason and consequence |
| --- | --- | --- |
| D01 | Promote browser DMs independently of room/native migration. | The implemented DM custody contract is narrower than room membership and gateway fanout. Supported modes get independent release gates. |
| D02 | Normal static builds default to direct; explicit 1 remains compatible. | A working supported feature must not require an indefinite opt-in. The actual default must be tested, not only a forced prototype build. |
| D03 | Explicit 0 pauses new outgoing file offers. | Rollback must preserve accepted work and must not secretly reinstate new pod payload uploads. Pause is not deletion or a global network kill switch. |
| D04 | Unknown build settings fail before output; unknown browser markers fail closed. | Typos or mixed cached assets must not select a different custody route. Emit one mode marker plus an additive build-info feature manifest. |
| D05 | Separate receive/control support from creation of new outgoing offers. | A paused capable client still needs exact receipts, metadata retry, download, checkpoints and local save. History opt-out and unsupported cryptography still withdraw capability. |
| D06 | Preserve a marked development-only legacy media fixture. | Existing admitted legacy sends and read compatibility need coverage. Test helpers are excluded from builds; no ordinary production setting selects legacy upload. |
| D07 | Keep 2 MiB, exact original-device identity, source quotas and wire versions fixed. | Default rollout does not include a separate limit, fanout or protocol expansion. Larger files receive an explicit limit result. |
| D08 | No automatic fallback to pod attachment storage. | A capability/network/storage failure retains or refuses work explicitly. Ordinary text signaling and old stored-file reads remain independent. |
| D09 | Direct-only file networking stays the default until explicit relay policy exists. | Call TURN settings are not file relay permission. Any approved relay forwards live encrypted packets and is labeled accurately. |
| D10 | Local history is required for current durable file custody. | Do not advertise durable acceptance when bytes and history cannot be retained. Disabled/failed storage must produce a precise recovery action. |
| D11 | Preserve old prepared sends, signed history and cryptographic ownership. | A routing change cannot rewrite admitted work, advance encryption twice or delete pending jobs to reclaim capacity. |
| D12 | Track implementation, local verification, push, CI and deployment separately. | Successful push is not proof of CI/deployment; local browsers do not establish physical iOS, public provider or separate-network support. |
| D13 | Update these records before ending a work session. | Each requirement needs an implementation pointer, evidence and next command so progress is recoverable without conversation history. |
| D14 | Keep implementation on `feature/browser-dm-direct-default` until release acceptance. | Main deploys automatically after successful CI. A feature-branch push preserves reviewable progress without publishing an unfinished default; CI/deployment state remains separate. |

## Mode contract

A new static build emits `proxion-direct-files=1` for direct or `0` for paused.
The feature manifest identifies browser-DM attachment mode and policy version.
Desktop/gateway mode retains its current routing. In browser mode, absent,
malformed or conflicting metadata means paused, unless an explicit legacy-media
development fixture marker is present. That marker is inserted only by the test
harness after building and must be absent from real artifacts.

Paused means no new outgoing original offer, including Forward/Send again.
Previously admitted work, incoming offers, protocol controls and local custody
remain available. Capability describes supported receive/control protocol, not
permission to create an outgoing offer. This distinction avoids stranding existing
negotiations on rollback.

The default mode applies to new supported browser DM files, voice notes and GIFs.
An older peer or unsupported mode gets an explicit explanation. Stored pod-backed
files remain readable; already prepared legacy sends retain their existing retry
contract. The local legacy fixture deliberately tests those paths and cannot
replace the independent default-composer acceptance.

## Release sequence and authorization

The user authorized committing/pushing the existing work, detailed plan documents
and beginning implementation. The existing 123 local commits were pushed to
`origin/main` at `ba79207`. Plans may be pushed independently. Keep the runtime
default candidate off main until its release acceptance passes, because a
successful main push can trigger Pages deployment after CI. The implementation
branch is `feature/browser-dm-direct-default`; it can be pushed after local
candidate verification to preserve reviewable progress. Do not introduce
another approval requirement for actions already authorized.

Physical/provider/network checks remain explicitly open where unavailable.
Record what was exercised and the actual supported boundary; do not turn a
mobile viewport or local CSS provider into physical-device evidence.

## Change procedure

Append a dated decision with its motivation, alternatives, affected requirement
IDs and tests before changing an established contract. Preserve superseded
decisions with their replacement pointer. Use client dates in acceptance names.
No unresolved design option should silently become an implementation default.

## Implementation decisions, December 3, 2026

The shared pure policy uses the .mjs extension so both the Node build CLI and
browser import the same rules without a package-wide module-format change.
Gateway static serving and offline fixtures must serve that extension with an
executable JavaScript MIME type; service-worker install and runtime caching must
both include it. Actual gateway/offline failures established these dependencies,
which now have live HTTP, worker and browser regression coverage.

The explicit legacy fixture updates its test build-info mode to
`legacy-fixture` and recomputes hashes after the local CSP/client-document
rewrites. It cannot masquerade as the normal production artifact. Its three
callers have a specific purpose; broad new fixtures must justify the old path
rather than globally disabling the new default.
