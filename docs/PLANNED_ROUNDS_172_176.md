# MVP finish line — rounds 172–176

2026-11-27. Planning baseline `a5b218e` (round 171 complete). These five plans
are written. Rounds 172–173 are complete locally on candidate
`269073d`; [acceptance evidence](ROUND_173_CLOSEOUT.md) is recorded. Deployment and physical acceptance remain outstanding.

| Round | Outcome | Depends on | Participation |
| --- | --- | --- | --- |
| [172](../PLAN_ROUND_172.md) | One final supported-feature audit, confirmed fixes and frozen candidate | 171 | Local work; confirm target support matrix |
| [173](../PLAN_ROUND_173.md) | Complete acceptance manifest for that candidate | 172 | Local/CI tools and retained artifacts |
| [174](../PLAN_ROUND_174.md) | Matching deployed version and passing two-person browser journey | 173 | User deployment/access and both people |
| [175](../PLAN_ROUND_175.md) | Actual device, remote-call and selected-provider evidence | 174 | Physical devices, networks and external services |
| [176](../PLAN_ROUND_176.md) | Evidence-backed MVP decision, support statement and handoff | 172–175 | Final user review |

## Scope and definition of done

The user selected the browser website on iOS, macOS and Linux.
Record the exact supported browser/OS and selected services during round 172;
this does not silently certify all browsers, desktop packages, mobile/PWA or
all Solid/push providers. Existing capability-gated unsupported protocols do not
become new features in these rounds.

Ready means no known unresolved failures on the supported surface, all required
software gates passing for one candidate, matching deployed code, and completed
required real-environment checks. It does not promise that unknown bugs cannot
exist. A configured job, historical run, required skip or simulated physical
check is not completion evidence.

Use [the manual checklist](MVP_FINISH_LINE_CHECKLIST.md) for rounds 174–175 and
[MVP_ACCEPTANCE_GATES.md](MVP_ACCEPTANCE_GATES.md) for required software groups.
The existing support/status documents have historical round-155 summaries;
rounds 173 and 176 reconcile them without rewriting old closeouts.

Product fixes after acceptance create a new candidate and return to round 173;
recheck affected deployment and physical journeys too. Keep original failures
alongside corrected reruns. Documentation-only evidence commits identify the
unchanged product tree instead of pretending it was newly retested.

The user handles pushes. No deployment, public publication, invitations or
messages are authorized by writing these plans. Do not mark manual work passed
without the people/devices/services involved. Do not reopen rounds 130–171 or
automatically add rounds after 176. Future feature ideas belong outside this MVP
finish line.

Selected MVP environment clarification (2026-11-27): Firefox on iOS, macOS and
Linux, using https://solidcommunity.net/. Public OIDC discovery succeeded; actual
provider sign-in and physical-device journeys remain pending. A supplemental Linux
Firefox 160.0.1 reference-controls journey passed. Closed-app push is optional;
foreground/in-app notifications remain required. See the round-173 closeout and
round-174/175 handoffs for the evidence boundaries.
