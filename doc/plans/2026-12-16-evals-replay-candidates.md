# Replay candidates for layer-2 issue evals (#17)

Draft for Rafael to pick from. Source: every `done` issue in Hub-Inovação-Jacto on
agentes (2026-12-16), excluding plugin-created eval issues. "Criteria" = the
description has a checklist, acceptance / done-when section or DoD.

Picking a case means recording, in the Evals page form **Replay a completed issue**:
base commit (the repo commit the work started from), acceptance criteria, required
artifacts, check commands and a cost ceiling. The replay runs on a copy of the agent
in a fresh worktree of the project's local clone and is scored on the criteria, never
against the historical diff.

## Before any replay can run

- `ekos-demo` (the HUB project) has only a repo URL: its primary workspace needs a
  **local clone on agentes under `/paperclip/`** (the only path mounted into the
  server container), and `enableIsolatedWorkspaces` must be on.
- Base commit for an issue: `git rev-list -1 --before=<issue started_at> main` in that
  clone, then check it predates the issue's first commit.
- Issues that need the live EKOS HML/PRD environment (marked **live env**) are not
  deterministic: replay them only if the checks can run offline.

## Candidates per role (recommended first)

| Role | Recommended | Alternates | Notes |
|---|---|---|---|
| tech-lead-architect | HUB-45 code review of the HUB-42 PR; HUB-50 rewrite the acceptance criteria (DoR not_ready) | HUB-68, HUB-49, HUB-72 | HUB-1/5/6/10–12/20 are the same 180-char /health epic, no criteria and no project: skip |
| backend-engineer | HUB-21 GET /health (FastAPI) + test | HUB-7 (Express/TS), HUB-2 (Node) | No project: replay needs a scratch repo per stack; HUB-17 has no criteria |
| frontend-engineer | HUB-27 legend filter key; HUB-44 side nav after F5 with modal | HUB-36, HUB-35, HUB-33 (a11y contrast) | All in ekos-demo with criteria: best replay set |
| mobile-engineer | — | — | **No completed issue.** Synthetic case only until mobile work lands |
| embedded-engineer | — | — | **No completed issue.** Synthetic case only until embedded work lands |
| devops-cloud-engineer | HUB-74 make the ekos-map API test project available in the workspace | HUB-88 install k6 in the runner workspace | HUB-87/89 are live-env incidents; HUB-19 has no criteria/project |
| qa-automation-engineer | HUB-28 review tests of the legend filter fix; HUB-46 QA of the HUB-42 fix tests | HUB-37, HUB-69 | HUB-3/8/14/22 are /health contract checks without a project |
| quality-orchestrator | HUB-30 release verdict for the legend filter fix; HUB-29 risk-based plan for it | HUB-47/48 (HUB-42), HUB-70/71 | HUB-79/80 depend on HML/PRD run outputs (**live env**) |
| test-basis-analyst | HUB-43 DoR of the HUB-42 acceptance criteria; HUB-67 test-basis review of SPEC-EKOS-1321 v2 | HUB-78 | HUB-25 is a smoke test |
| api-functional-specialist | HUB-84 CHECK-A contract conformance | HUB-86, HUB-85 | All **live env** (ekos-map HML); HUB-62/63 are connectivity only. Likely needs recorded responses (WireMock/Microcks) to be replayable |
| e2e-automation-specialist | HUB-32 legend filter e2e check on /maps | HUB-41, HUB-51 | Needs a browser on agentes and the app running in the worktree |

## Gaps to decide

1. Mobile and embedded: synthetic only for now, or source real issues from another
   project?
2. API functional: accept live-env replays (non-deterministic), or record HML
   responses first?
3. Backend /health issues: replay on a scratch repo per stack, or skip in favour of
   ekos-demo backend work when it exists?
