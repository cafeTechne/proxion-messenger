# Application remediation progress

One plan per review finding or gap. The [progress ledger](PROGRESS.json) is the
resume point. Read its active task, inspect git status and that task's execution
record before taking any new action. Each implementation is validated and
committed before the next task starts. A stopped or restricted action stays
identified; completed work is not replayed automatically.

| Order | Item | Starting state |
| --- | --- | --- |
| 1 | [REV-03: Malformed saved preferences can prevent application startup](REV-03.md) | planned |
| 2 | [REV-04: Clear DM history reports success after a failed clear](REV-04.md) | planned |
| 3 | [REV-05: Reset all local data wipes unrelated same-origin storage](REV-05.md) | planned |
| 4 | [REV-01: Browser backup and recovery controls call unavailable gateway endpoints](REV-01.md) | planned |
| 5 | [REV-02: Import Data escapes browser feature gating](REV-02.md) | planned |
| 6 | [REV-06: Denied preference storage can interrupt message rendering](REV-06.md) | planned |
| 7 | [REV-07: Failed tab takeover leaves Use here permanently disabled](REV-07.md) | planned |
| 8 | [REV-08: Required prompts accept empty submissions](REV-08.md) | planned |
| 9 | [REV-09: Reentrant confirmation replacement can orphan a caller](REV-09.md) | planned |
| 10 | [REV-10: Push reachability host classification is inaccurate](REV-10.md) | planned |
| 11 | [REV-11: GIF favorites keep database upgrades blocked](REV-11.md) | planned |
| 12 | [REV-12: npm check:solid-sdk points to a nonexistent file](REV-12.md) | planned |
| 13 | [REV-13: Visible profile and pairing states still bypass translations](REV-13.md) | planned |
| 14 | [REV-14: Pages deployment is independent of successful application CI](REV-14.md) | planned |
| 15 | [REV-15: The served authentication bundle is not tied to the audited lockfile by a build gate](REV-15.md) | planned |
| 16 | [REV-16: HTTPS outbound destination validation is not enforced at connection time](REV-16.md) | planned |
| 17 | [REV-17: Outbound address policy omits multicast ranges](REV-17.md) | planned |
| 18 | [REV-18: Async outbound helpers perform blocking DNS work on the event loop](REV-18.md) | planned |
| 19 | [REV-19: POST helpers buffer responses without the GET/request body caps](REV-19.md) | planned |
| 20 | [REV-20: Locked dependencies have unresolved advisory entries](REV-20.md) | planned |
| 21 | [REV-21: Public capability wording still exceeds the verified browser surface](REV-21.md) | planned |
| 22 | [GAP-01: Deployed revision and actual two-person journey](GAP-01.md) | needs_external_evidence |
| 23 | [GAP-02: Physical Firefox on iOS, macOS and Linux](GAP-02.md) | needs_external_evidence |
| 24 | [GAP-03: Real networks and OS integration](GAP-03.md) | needs_external_evidence |
| 25 | [GAP-04: WebID DM action parity](GAP-04.md) | planned |
| 26 | [GAP-05: Room administration and voice parity](GAP-05.md) | planned |
| 27 | [GAP-06: Native media and local-history portability](GAP-06.md) | planned |
| 28 | [GAP-07: Draft language completeness and human review](GAP-07.md) | planned |
| 29 | [GAP-08: Unclean asynchronous teardown](GAP-08.md) | planned |
| 30 | [GAP-09: Python/Rust advisories and packaged desktop](GAP-09.md) | needs_external_evidence |
| 31 | [GAP-10: Historical empty ACP inbox resource](GAP-10.md) | planned |
| 32 | [GAP-11: Static OIDC configuration](GAP-11.md) | planned |
| 33 | [GAP-12: Monolithic host and incomplete proof of absence](GAP-12.md) | planned |

Final status lives in the ledger and individual plans. Table states above are the initial scheduling snapshot.
