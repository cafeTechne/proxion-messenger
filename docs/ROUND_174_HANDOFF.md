# Round 174 deployment and two-person handoff

2026-11-27. **Pending user deployment and actual two-person results.**

- Candidate being validated: `f35944c10eb407ad0c9de190cc140a7aca9d3745`.
- User-supplied app: https://cafetechne.github.io/proxion-messenger/app/.
- Required browser targets: Firefox on iOS, macOS and Linux. Record actual browser/OS versions
  and each participant's device before testing. Packaged desktop is not selected.
- Prior public read-only probe (before autonomous follow-up): HTML and worker returned HTTP 200; worker cache v334
  differed from old candidate v344; current candidate is v358. A cache number does not establish the deployed SHA.
- The repository Pages workflow builds the gateway-less browser app using
  `web/scripts/build-web.mjs`. Source changes under `web/` trigger it when pushed.
  No push, workflow dispatch, deployment or messages were performed here.

After rounds 397–546 software acceptance passes, the user should push the candidate-bearing branch and
check the Pages workflow's actual deployed revision. Verify the new worker/build
on both an existing tab and a clean browser session before claiming parity.
Do not replace ordinary update behavior with an undocumented hard-refresh ritual.

Run D01–D12 in [the manual record](MVP_FINISH_LINE_CHECKLIST.md), with each account
owning/approving once. The critical result is invite → visible request → one
approval → automatic membership/sidebar/history, followed by reload on both
clients, friendship/DM entry and retained conversation access. Record actual
results; a local scripted equivalent cannot sign off the real pair's deployment.

Selected provider: https://solidcommunity.net/; public OIDC discovery returned
HTTP 200, but authenticated access has not been tested. Closed-app push is optional
for this MVP; foreground/in-app notifications remain required. Needed from the
users: actual browser/OS versions and completed observations.
Omit credentials and private messages. iOS/macOS physical calls, permissions,
notifications and remote-network behavior belong to round 175 as well.

If rollback is needed, identify the previously deployed working revision and its
matching assets/configuration first, then redeploy that revision through the
existing workflow under user control. Do not reset identity, clear private history,
reset ratchets or delete retained prepared sends to troubleshoot an update.
A product fix after acceptance requires full software acceptance on the new candidate.
