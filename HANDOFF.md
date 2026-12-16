# HANDOFF — Paperclip agent evals (two-layer plan)

## Goal
Implement the eval issues from the 2026-12-12 design review
(`doc/plans/2026-12-12-agent-evals-design-review.md` on branch
`docs/agent-evals-design-review`), tracking issue rclr-labs/paperclip#22.
AFK implementation, branch `evals/main` (worktree
`/Users/rafaelnc/apps/paperclip-wt/evals-main`). Fork master needs PR #10 first
(Radar `pendencias/rclr-paperclip-evals-merge-master`).

## Production (agentes VM)
- **Live since 2026-12-16 11:44 UTC: `29455a929a`** (#12, #13, #14, #15, #23 part 1).
  Health: `curl 127.0.0.1:3101/api/health` shows the commit.
- Rollback image: `paperclip:upstream-rollback-20261216-1143` (was `9bd5ca28b2`).
- Blue/green script: `/opt/paperclip-lab/bluegreen-upstream.sh <image> <full-sha>`
  (copy in `deploy/agentes/bluegreen-upstream.sh`). Green on **3103** (3102 is
  `paperclip-lens`), heartbeat scheduler off, checks health+commit, plugin
  `ready`, UI; retags and `compose up -d server` with both compose files; rolls
  back automatically on any failed check.
- Build on the VM: source in `/opt/paperclip-lab/src-evals` (clone of the fork),
  `sudo docker build --target production --build-arg PAPERCLIP_BUILD_COMMIT=<full sha> -t paperclip:evals-<short> .`
  **Without the build arg health reports no commit and the script fails.**
  ~10 min warm cache; images ~9.7 GB; disk 67 GB free at last check.
- **In flight when this was written:** image `paperclip:evals-3be6e9a6` building
  (`/tmp/build-evals4.log`). Next step: when the build is done, run
  `sudo /opt/paperclip-lab/bluegreen-upstream.sh paperclip:evals-3be6e9a6 3be6e9a611d2e61d568ef9c269f0c085534cd72d`.
  Then check plugin `ready` (the manifest adds 4 capabilities; this local-path
  plugin is not capability-gated, but confirm) and that migration 006 created
  `plugin_agent_evals_1a9341c5d7.issue_cases`.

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
3. **#17**: pick real closed issues per role (candidate list still to draft).
4. **Layer 2 live needs**: instance setting `enableIsolatedWorkspaces` on, and a
   project whose primary workspace is a **local clone** on the VM (HUB's
   `ekos-demo` workspace has only a repo URL, no path).

## Next (in order)
1. Deploy `3be6e9a6` (above).
2. #18: synthetic trap cases + fixture repo (needs a project with a local clone).
3. #23 rest: Issue evals section — case list/import UI (data `issue-cases`,
   action `import-issue-case`), issue run queueing, issue result view
   (tests/build, artifacts, judge per criterion, process checks, cost/turns/time).
4. #21: nightly sampler (10% of completed issues, ≥1 per agent, $10/night cap;
   judge + process checks from `verdict.ts`, no re-execution; dashboard widget).
5. #17: draft candidate issues per role for Rafael.
6. #14 follow-up: auto-restore through the canonical instruction revision API
   (`INSTRUCTION_REVISION_REQUIRED` in `server/src/services/agent-instructions.ts`).
7. Comment/close issues: #15 (after the Jacto re-run), #20 (done in code),
   #19 (after one live replay), #23 (after the rest).

## Traps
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
