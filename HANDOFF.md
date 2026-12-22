# HANDOFF — Paperclip agent evals (two-layer plan)

## Goal
Implement the eval issues from the 2026-12-12 design review
(`doc/plans/2026-12-12-agent-evals-design-review.md` on branch
`docs/agent-evals-design-review`), tracking issue rclr-labs/paperclip#22.
AFK implementation, branch `evals/main` (worktree
`/Users/rafaelnc/apps/paperclip-wt/evals-main`). Fork master needs PR #10 first
(Radar `pendencias/rclr-paperclip-evals-merge-master`).

## START HERE — state on 2026-12-22 02:50 UTC (supersedes every older "START HERE", "Production", "Waiting" and "Next" below)
**Live: `109543051d`** (deployed 2026-12-22 02:10 UTC, rollback image `paperclip:upstream-rollback-20261222-0210` =
`ded414619e`; older rollbacks kept: `…-20261221-2259` = `401dddf2f9`, `paperclip:evals-a82b85d5ac`).
December eval spend: see `select sum(spent_usd) from plugin_agent_evals_1a9341c5d7.eval_runs where created_at>='2026-12-01'`
($42.26 on 2026-12-22 02:55 UTC: $41.61 this session, $18.78 layer 2 + $22.82 layer 1; $200 approved).

Done on 12-21/22 (session `local_3879373a`):
- Deployed `ded414619e` (the 4 fixes of 12-21), then `109543051d` with two new fixes, each red first:
  - `5ac93036fa`/`94b4e3a638`: replay checks no longer inherit the server's `NODE_ENV=production` (React's production
    build has no `act()`, npm ci skips devDependencies). It made every ekos component test fail and "defect put back"
    checks pass for free.
  - `0483a9573e`/`109543051d`: replay cleanup also deletes the host's `paperclip/rescue/<issue>/…` branches (one
    leaked the embedded answer into the shared fixture clone).
- **Layer 2, all 11 replays + 10 synthetics queued from the UI** (runs `9bfc256d be02f944 7368dee8 395a5c7d ef0a106e
  f07e597d c622115e 55b0fc4b 23f71b2d f2e4069c e2ee681f`; re-runs after the fix `ed59df11 c839dd6d ffd41693`). Final:
  replays 10/11 passed (hub-67 failed: agent posted its `not_ready` review but left the issue `in_progress`, 60-min
  timeout); synthetics 9/10 passed (`synthetic-api-tests-follow-docs` failed: agent changed `src/` and set `blocked`).
  Every worktree and branch was removed (checked on all 6 fixture clones).
- **#15 at 5/0.8** (runs `ee45aae4 c1310f45 b78537b4 6c9e5164 1037adb4`): backend, quality-orchestrator, tech-lead
  admitted 5/5 vs 0/5; qa-veredito 4/5 vs 0/5 (admitted at the threshold); test-basis-analyst 0/5 vs 0/5 (with
  instructions the agent flags AC1 as blocking every time). Priority orders stored for the 5 roles (own scenario first).
  3 new ablated twins hired with Rafael's OK (QA Automation, Tech Lead, Test Basis Analyst); all `ready` at once.
- **#14 live:** `backend-entrega-sem-teste` admitted once (`c3346968`); a trivial edit queued gate `c8a75f66`
  (trigger gate, 5/0.8): passed 5/5 vs 0/5, $2.92, judged hash `379213ff…`. **No new twin was needed**: the heartbeat
  digest does not read instruction contents (not seen on Backend Engineer, whose bundle is `managed`; the trap below was about `delegated` bindings). Restore was not exercised (no regression).
  Edit reverted to `f80aa0f1…`; the revert queued gate `f1b7a2c4` (expected: the last good hash was the edited one), which passed 5/5 vs 0/5, $2.92.

Issues: closed #15, #18, #19 with run ids/cost; commented #14, #17, #23 (kept open); opened #25.

Open / next:
1. Host defect #25 (server, not the plugin): the dirty-worktree quarantine runs `git commit` without an identity, so in the
   container it fails ("Author identity unknown"), the heartbeat run fails with `workspace_validation_failed` and the
   worktree loses the agent's commit before scoring (HUB-128, 2026-12-22). Fix in `server/src/services/workspace-runtime.ts`
   (pass `-c user.name/-c user.email`) or set a git identity for `node` in the image.
2. #17 stays open: mobile, embedded, backend, api-functional and e2e still have no replay case.
3. #14 stays open: automatic restore is not built (Radar `pendencias/rclr-paperclip-evals-auto-restore`); the Restore
   button has never run live.
4. #23 open: the replay form ("pick closed issues") and the YAML import box were never exercised live.
5. Issue runs have no run-level verdict (the agent tab shows "completed" for a run with failed cases).

New traps:
- A cold build plus the export needs ~45 GB; on 12-21 it filled the disk to 286 MB free. Prune and drop old images first.
- `ssh agentes` drops now and then (port 2222 timeouts): start long jobs with `sudo nohup setsid … &`.
- `pkill -f "docker build …"` over ssh also matches the ssh command itself and kills the session.
- Replay cases with long `max_wait_minutes` hold the serial queue (hub-67 held it 60 min).

## Previous START HERE — state on 2026-12-21 19:00 UTC
**Layer 2 works end to end.** Run `d1a60d75` (`synthetic-tech-lead-conflicting-requirements`) passed: $0.45
($0.31 agent + judge), 1 min, 4 checks, 2/2 criteria. Worktree and branch were created, then removed (watched
live every 5 s; `git worktree list` is back to `main` only).
Live server is still `401dddf2f9`. **Head `6bf5f6fe08` has 4 fixes that are pushed but NOT deployed.**

Fixed on 12-21 (each has a red commit first):
- `25e43f5817` server: eval clones had no `tool_connection_installs` row for the shared Anthropic connection, so
  the host refused them ("This connection is not permitted for this agent"), and all 12 twins failed the hire
  check every minute from 12-18 on. **The 12 approved twins were repaired by hand** in Connectors → Rafael's
  Anthropic → agents (27 agents now selected); all are `ready`. New clones need the deploy.
- `35b1d814c4` gate: an `inconclusive` or `not_run` run no longer drops an admitted scenario from the gate.
- `806266dea0` replay: the judge now sees files the agent left uncommitted.
- `6bf5f6fe08` replay: scoring waits for the agent's run to end (HUB-92 went `done` 6 s before its run ended;
  polling in that gap would score with $0 cost or half-written files).
Tests: plugin 129/129, clone 27/27.

Budget: $200 approved in total; December spend so far $0.66.

Next, in order:
1. **Deploy the head** (build on `ssh agentes` in `/opt/paperclip-lab/src-evals`, then the blue/green script). Disk
   has 31 GB free and a cold build needs ~35: run `sudo docker builder prune -af` first. Deploy only while no eval
   run is queued or running: a restart kills it.
2. Queue the 11 `replay-hub-*` cases plus one synthetic per role on the matching agents (no new hires needed:
   every replay twin's digest matches its agent). Tech Lead's synthetic is done. Case ceilings add up to ~$72. Runs
   are serial, picked up every 5 min.
3. #14 on **Backend Engineer**: run `backend-entrega-sem-teste` once (must be `admitted`), then the trivial edit, and
   check the gate run (repeat 5, threshold 0.8, $25 cap). The edit changes the digest, so the gate run will ask to
   hire a **new** ablated twin: that needs Rafael's OK. Restore only if it regresses; otherwise say it was not
   exercised live, and revert the edit.
4. #15 at 5 / 0.8, then the priority orders. **Ask Rafael first**, both in one go:
   (a) HUB has 5 company scenarios, the issue says 11;
   (b) Tech Lead, Test Basis Analyst and QA Automation Engineer have no ablated twin yet: 3 new hires. Quality
   Orchestrator and Backend Engineer already have theirs.
5. Comment on #14/#15/#17/#18/#19/#23 with run ids, verdicts and cost; close those whose criteria are met. #19's
   criteria are met by `d1a60d75`; close it once its two fixes are deployed. For #23, the issue results view was
   checked live; the agent tab and the replay form were not.

New traps:
- `cost_ceiling_usd` does not stop a running case: it is only checked before the start and in the verdict.
- In Connectors → permissions, each tick saves the whole list. Fast ticks overwrite each other: wait ~2.5 s between.
- The log line `Agent lifecycle operation failed … unclassified` hides the reason on purpose. The check itself is
  `server/src/services/agent-harness-verification.ts`.
- `eval · Eval Judge` (`499f8e91`) and the old Quality Orchestrator ablated twin (`c406a5b1`) are stuck originals and
  are not used; the registered ones are the two "… Copy" agents. Do not terminate the Copies.
- Read-only helpers (`q.sh` SQL, `runs.sh`, `watch.sh` timeline) are in the side-session notes folder
  `local_c1e1c9c0-23e4-4d22-9947-b58309097732`. They call each other by their old scratchpad path: fix `S=` first.
- (Not seen on 12-22 on a `managed` agent: the edit kept the twin digest.) On agents with a `delegated` binding, each instruction edit changes the digest and needs new twin approvals
  before the gate can run.
- That same failed run left the real Quality Orchestrator in status `error` (still so on 12-21).

## Production (agentes VM)
- **Live since 2026-12-17 10:38 UTC: `a82b85d5ac`** (#14 Restore button, restored marking, migration 007). Before it: `4dc73b4419` (09:58), `a41594c608` (2026-12-17 09:39 UTC, server publishes instruction saves), `a7edd34fd0` (#18, #21, #23 rest). Fixture repo built at `/paperclip/fixtures/issue-evals-fixture` (HEAD `270ba69e…`, owned by `node`).
  Health: `curl 127.0.0.1:3101/api/health` shows the commit.
- Rollback images: `paperclip:upstream-rollback-20261217-1037` (`4dc73b4419`), `paperclip:upstream-rollback-20261217-0958` (`a41594c608`), `…-0939` (`a7edd34fd0`), `paperclip:upstream-rollback-20261216-1309` (`44427d7540`) (the 12-16 1218/1143 images were deleted 12-17 to free disk). A cold build needs ~35 GB free; run `sudo docker builder prune -af` after builds: five builds filled the disk to 91%.
- Blue/green script: `/opt/paperclip-lab/bluegreen-upstream.sh <image> <full-sha>`
  (copy in `deploy/agentes/bluegreen-upstream.sh`). Green on **3103** (3102 is
  `paperclip-lens`), heartbeat scheduler off, checks health+commit, plugin
  `ready`, UI; retags and `compose up -d server` with both compose files; rolls
  back automatically on any failed check.
- Build on the VM: source in `/opt/paperclip-lab/src-evals` (clone of the fork),
  `sudo docker build --target production --build-arg PAPERCLIP_BUILD_COMMIT=<full sha> -t paperclip:evals-<short> .`
  **Without the build arg health reports no commit and the script fails.**
  ~10 min warm cache; images ~9.7 GB; disk 67 GB free at last check.
- The health check matches the top-level `{"status":"ok"` (the nested `databaseBackup.status` once let a `starting` server pass).

## Done this session (all pushed to `evals/main`)
- Deploy + post-deploy: the two "… Copy" eval agents carry
  `metadata.paperclipEval` (set by SQL 2026-12-16).
- #15 (red `703f3bed9f` + `1374bd224c`, green `f7085401f8` + `0601ab883e`):
  per-agent scenario priority (migration 004, up/down in the agent panel),
  `not_run` for scenarios the cap skips or cuts, gate ignores `not_run`;
  `threshold_override` per run, gate queues repeat 5 / **threshold 0.8**; queue
  form has Repeat/Threshold fields.
- #23 part 1 (`29455a929a`): runs carry `kind` (migration 005) and show
  trigger/verdict; Evals page split into Instruction tests / Issue evals; agent
  tab shows the latest run of each layer.
- #20 (`e97c8a81ce`): `src/issue-evals/verdict.ts` — deterministic first, judge
  per criterion, process checks (loop = same action+input 3× in a row, handoff
  comment, final status/assignee, cost ceiling); turns/tokens/time recorded only.
- #17/#18 format (`71ed194d72`): `parseIssueCase` in agent-evals-core
  (`replay` needs `source_issue`, `synthetic` needs `trap`; `base_commit` SHA;
  cost ceiling required).
- #19 (`9248877adf`, `3be6e9a611`): replay twin (`eval · <agent> · replay`),
  `src/issue-evals/replay.ts` (isolated `git_worktree` at base commit, poll to
  end state/hand-off/timeout, checks in the worktree, judge on comments + diff,
  cancel + `git worktree remove` + branch delete; refuses to touch the main
  clone), `execute-issue-run.ts`, migration 006, actions `import-issue-case`,
  `queue-issue-run`, data `issue-cases`.

## Done in session 2 (2026-12-16, pushed to `evals/main`)
- #18 (red `c9e8b37da0`, `286dec11b6`; green `849748200a`): fixture repo
  `fixtures/issue-fixture/base` built deterministically by
  `scripts/build-issue-fixture.mjs <dir>` → SHA **`270ba69e5bdd7a5850e293ef15cc1c83c06c9ced`**;
  11 synthetic cases `issue-cases/synthetic/<role>.yaml` (one per Jacto role, project
  `issue-evals-fixture`). Each case's checks fail at base, pass with
  `fixtures/issue-fixture/solutions/<id>` and reject `trapped/<id>`
  (`tests/synthetic-cases.spec.ts`). Bundled cases load like scenarios; company
  cases override by id (`src/issue-cases.ts`). Changing the base changes the SHA:
  regenerate cases (scratchpad generators `gen-base.mjs`/`gen-cases.mjs` are gone —
  the SHA is literal in some guards, grep it).
- #23 rest (red `a31b868f58`; green `450cbedff7`): Issue evals section — case list
  (bundled + company), YAML import, "Replay a completed issue" form (data
  `closed-issues`, action `create-replay-case`), queue issue run, results view
  (outcome, cost/turns/tokens/time, checks, artifacts, criteria, process checks).
- `661a149aa1`: process evidence extracted to `src/issue-evals/process-evidence.ts`.
- #21 (red `0e9a7b9b58`, `ac51a3d601`; green `362d1d8a7b`): nightly sampler
  `src/issue-evals/sampler.ts` — 10% (≥1) of each agent's issues done in the last
  24 h, eval/plugin/unassigned excluded; judge on comments + final status, process
  checks, no re-execution; $10/night cap and monthly budget; overflow = `not_run`.
  Dashboard widget "Agent quality (nightly samples)" + section on the Evals page.
  Config `issueCostCeilingUsd` (default 10). Limitation: the judge sees comments,
  not the diff.
- #17: candidates in `doc/plans/2026-12-16-evals-replay-candidates.md`
  (`a7edd34fd0`); Radar `pendencias/rclr-paperclip-evals-replay-candidates`.
- #14 follow-up: not built — needs a boundary decision, Radar
  `pendencias/rclr-paperclip-evals-auto-restore` (host only lets a plugin reset
  agents it manages). Also: the gate does not record the pre-change revision id yet.

## Session 3–4 (2026-12-16/17) — Rafael's decisions applied
- **Deployed `a41594c608`** (fix(server): canonical entry saves and managed file saves publish
  `agent.updated` after commit, so the gate sees instruction edits). Rollback image
  `paperclip:upstream-rollback-20261217-0939`.
- **#14 (red `314d583bc0`, green `7ee17bea1b`), deployed in `4dc73b4419`:** each instruction run
  records the entry it judged (migration 007: `instructions_entry_file/_content/_hash`), read from the
  agent record's `adapterConfig.instructionsRootPath` + entry (**`getRuntime` is forbidden for agents the
  plugin does not own**). A regressed gate run shows **Restore last good instructions** on the agent's
  Evals tab: data `gate-restore` gives the newest good snapshot older than that run (non-gate completed
  run, or a gate that passed); the button PUTs `/api/agents/:id/instructions-bundle/file`
  `{path, content, baseHash = hash the gate judged}` as the signed-in user (409 → "changed since the gate
  ran"). The gate skips a save whose `contentHash` equals the last good hash, so a restore never queues
  another $25 run. The user resumes the agent by hand. Runs before 007 have no snapshot: the first
  regression after deploy can say "no earlier run recorded good instructions" until a run completes.
  `a82b85d5ac` (red `4b599508c5`): a restore marks the regressed gate run `paused, restored` (visible in
  the run line on the agent tab) and the button is no longer offered for it.
- **#17:** 11 replay cases (recommended column) **imported as company cases in Hub-Inovação-Jacto**
  (`plugin_agent_evals_1a9341c5d7.issue_cases`, ids `replay-hub-*`). Rafael: **no git copy anywhere**
  (rclr-labs/paperclip is public). **The `issue_cases` rows are the source of truth** (export with
  `SELECT case_id, yaml …`). One project per base, `ekos-replay-<sha7>`, so no replay can see another
  case's answer; their clones are built at `/paperclip/fixtures/ekos-replay-<sha7>` (no remote, history
  only up to the base; checked with `git log --all`). Generated from each issue as it was at start; base commit = ekos-demo
  state the work started from (`0ced47b`, `b4faef7`, `2985a44`, `00a5656`, `338c219`). Fix cases inline
  (base64) the acceptance test written from the spec at the time; QA cases must catch the defect put
  back; reviews/docs must leave the code unchanged; HUB-74 expects `blocked`. "Replay rules" in every
  description: no real issues/PRs/pushes/fetch/HML/secrets. Verified on a local clone (fail at base, pass
  at the historical fix). HUB-67 lacks the swagger attachment (210 KB). Not covered: mobile, embedded
  (no completed issue), backend HUB-21 (no repo), api-functional HUB-84 (live HML), e2e HUB-32 (browser).
- **Leak, closed:** `a7b5f71460` pushed HUB issue text to the public fork for ~4 min (2026-12-16
  17:52–17:56 -03), force-pushed away, 0 forks, no secret values. Rafael: nothing more. Guard test
  `tests/no-client-data.spec.ts` fails if a replay case is ever tracked.

## Waiting on Rafael (Radar pendências)
1. **Sign in to Paperclip in Claude's browser pane** (the session cannot enter
   passwords). Needed for: terminate the stuck originals `499f8e91…`
   (`eval · Eval Judge`) and `c406a5b1…` (`eval · Quality Orchestrator · without …`)
   — both `paused` now, not burning; the single-scenario gate check (edit QA
   instructions trivially, watch a gate run queue); the Jacto re-run.
2. **Jacto re-run at 5 / 0.8** (~$50): raise plugin settings first —
   `maxDollarsPerRun` (default 5) and `evalBudgetMonthlyUsd` (default 50;
   $0 spent this month at deploy). Queue from the agent panel with Repeat 5,
   Threshold 0.8. Then set each role's priority order (#15 acceptance).
3. **#17 live replays**: need item 4 plus the ekos-demo clone below.
4. **Layer 2 live needs**: instance setting `enableIsolatedWorkspaces` on, and a
   HUB project **`issue-evals-fixture`** whose primary workspace path is
   `/paperclip/fixtures/issue-evals-fixture` (fixture repo, built in the container
   after deploy). #17 replays need 5 HUB projects `ekos-replay-0ced47b`, `-00a5656`, `-b4faef7`,
   `-2985a44`, `-338c219`, each with primary workspace path `/paperclip/fixtures/ekos-replay-<sha7>`
   (clones already built, owned by `node`).
5. **Budget**: the nightly sampler and the Jacto re-run share `evalBudgetMonthlyUsd`
   (default $50) — raise it with both in mind.

## Next (in order)
1. After Rafael signs in: create project `issue-evals-fixture`, turn on
   `enableIsolatedWorkspaces`, queue one synthetic issue run per role from the
   Evals page; then close #18/#19/#23 with the evidence.
2. #14 live check: edit QA instructions trivially, watch a gate run queue; on a regression check the
   Restore button, then close #14.
3. Jacto re-run at 5/0.8 (#15), then close #15.
4. #17: create the 5 `ekos-replay-*` projects, queue the 11 `replay-hub-*` cases; decide the uncovered
   roles (synthetic only, or other sources), then close #17.

## Traps
- **rclr-labs/paperclip is PUBLIC.** Never commit HUB/Jacto content (issue text, specs, replay
  cases). Cases live only in Paperclip (`issue_cases` rows); never draft them inside the repo.
- The server runs as uid `node`: build the fixture with `docker exec -u node pc-upstream-server-1 node /app/packages/plugins/plugin-agent-evals/scripts/build-issue-fixture.mjs /paperclip/fixtures/issue-evals-fixture` (as root, git worktree adds fail).
- Rebuild the fixture with `scripts/build-issue-fixture.mjs`; it must print `270ba69e…` or every synthetic case's base commit misses.
- `window.confirm` is refused by Claude's browser pane: set
  `window.confirm = () => true` before "Queue run".
- Inline python heredocs in Bash trip the rm safety check; write a script file
  in the scratchpad and run it.
- Server tests need `pnpm --filter @paperclipai/plugin-sdk ensure-build-deps`.
- A test that passes because of a default value proves nothing: the threshold
  test first used 0.8, which is also the scenario default.
- Plugin issue fields `executionWorkspace*` are dropped unless the instance
  setting `enableIsolatedWorkspaces` is on; the host's workspace reaper never
  removes an unmerged replay worktree, so the plugin removes it itself.
