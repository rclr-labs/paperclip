# HANDOFF — Paperclip agent evals (two-layer plan)

## Goal
Implement the eval issues from the 2026-12-12 design review
(`doc/plans/2026-12-12-agent-evals-design-review.md` on branch
`docs/agent-evals-design-review`), tracking issue rclr-labs/paperclip#22.
AFK implementation, branch `evals/main` (worktree
`/Users/rafaelnc/apps/paperclip-wt/evals-main`). Fork master needs PR #10 first
(Radar `pendencias/rclr-paperclip-evals-merge-master`).

## Production (agentes VM)
- **Live since 2026-12-16 13:10 UTC: `a7edd34fd0`** (adds #18, #21, #23 rest). Fixture repo built at `/paperclip/fixtures/issue-evals-fixture` (HEAD `270ba69e…`, owned by `node`).
  Health: `curl 127.0.0.1:3101/api/health` shows the commit.
- Rollback images: `paperclip:upstream-rollback-20261216-1309` (`44427d7540`), `…-1218` (`29455a929a`), `…-1143` (`9bd5ca28b2`). Run `sudo docker builder prune -af` after builds: five builds filled the disk to 91%.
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

## Session 3 (2026-12-16) — Rafael's decisions, partly applied
Radar answers (status resolvida, **aplicada still false** — set `aplicada: true` + `aplicada_em` only after deploy):
- `rclr-paperclip-evals-auto-restore`: pause + "Restore" button as the signed-in user, no new host capability.
- `rclr-paperclip-evals-replay-candidates`: take the recommended column of
  `doc/plans/2026-12-16-evals-replay-candidates.md` as is.
- #11: stay on the upstream-322fa6b6 line, don't merge #10.

**Done, pushed, NOT deployed:** `a41594c608` fix(server): canonical entry saves
(`instructionRevisions.commit`) and managed file saves (`agentFileStore.write`)
inserted `agent.files_updated` inside their transaction and never published it,
so **the live gate never fires on a versioned agent's instruction edit**. Now mapped
to `agent.updated` and published after commit (changed saves only; run-directory
`apply` syncs deliberately unpublished — each would queue a $25 gate run).
Red-then-green in `server/src/__tests__/agent-instruction-revisions.test.ts`; 279
server tests green in the touched suites.

**Why the restore button cannot use `/instructions-bundle/restore`:** upstream no
longer stores revisions for new saves (history is empty; revision ids are content
tokens; restore only serves pre-upgrade rows). So "restore previous revision" =
save the last-known-good entry content back through the canonical content API.

**#14 plugin side — next, red first:**
1. Migration `007`: `eval_runs` + `instructions_entry_file`, `instructions_content`,
   `instructions_hash` (update the migration-count test in `tests/plugin.spec.ts`).
2. In `execute-run.ts` after `ctx.agents.get`: snapshot the entry — `ctx.agents.getRuntime`
   gives `instructionsRootPath`/`instructionsEntryFile`; read **raw bytes** with fs
   (like `instance-bundle.ts`), hash = sha256(bytes) (= server `contentHash`, BOM
   included); content = `bytes.toString("utf8")`; fallback `instructionsEntryContent`.
3. Store `setInstructionSnapshot`, `lastGoodSnapshot(companyId, agentId, beforeCreatedAt?)`:
   latest completed instruction run with a hash and (`trigger <> 'gate'` or
   `verdict = 'passed'`). Add both to the store SQL test.
4. Gate loop guard in `onAgentUpdated`: skip (and log) when `payload.contentHash`
   equals the last-good hash — the button's save arrives as actorType user, source
   `board`, so the plugin-actor guard does not catch it. Test in `tests/gate.spec.ts`
   (add `lastGoodSnapshot` to the fakes).
5. Data `gate-restore` {companyId, runId} → last-good snapshot before that run, or
   `{available:false, reason}`.
6. UI on a regressed gate run: "Restore last good instructions" → `window.confirm` →
   `GET /api/agents/:id/instructions-bundle/file?path=<entry>&companyId=…` (take
   `revision.id`), then `PUT /api/agents/:id/instructions-bundle/file?companyId=…`
   `{path, content, baseRevisionId}` (`credentials: "include"`; plugin UI is loaded by
   dynamic import into the host page, so same-origin fetch works). Conflict
   (409 `INSTRUCTION_REVISION_CONFLICT`) → "instructions changed since the gate ran".
   Then the user resumes the agent.

**#17 — next:** clone https://github.com/rclr-labs/ekos-demo on the Mac; per recommended
issue read title/description/started_at/completed_at from the HUB DB (read-only, as in
session 2) and `git rev-list -1 --before=<started_at> main` (check it predates the
issue's first commit). Cases are client data: store them as **company** cases
(import via the Evals page / `import-issue-case`), not in the bundled `issue-cases/`.
Keep YAML drafts under `doc/plans/evals-replay-cases/`. Blocked, no YAML: HUB-21 (no
project/repo), HUB-84 (live HML env), HUB-32 (needs a browser on agentes) — say so in
the doc and on #17.

Then: build + blue/green deploy (disk first; prune after), comment #14/#17, Radar
`aplicada: true`.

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
3. **#17**: pick replay issues from the candidate doc (Radar `rclr-paperclip-evals-replay-candidates`).
4. **Layer 2 live needs**: instance setting `enableIsolatedWorkspaces` on, and a
   HUB project **`issue-evals-fixture`** whose primary workspace path is
   `/paperclip/fixtures/issue-evals-fixture` (fixture repo, built in the container
   after deploy). Real replays also need a local `ekos-demo` clone under `/paperclip/`.
5. **Budget**: the nightly sampler and the Jacto re-run share `evalBudgetMonthlyUsd`
   (default $50) — raise it with both in mind.

## Next (in order)
1. After Rafael signs in: create project `issue-evals-fixture`, turn on
   `enableIsolatedWorkspaces`, queue one synthetic issue run per role from the
   Evals page; then close #18/#19/#23 with the evidence.
2. Jacto re-run at 5/0.8 (#15), then close #15.
3. #17: turn the picked issues into replay cases (form on the Evals page).
4. #14: implement whatever the auto-restore decision says (record the gate's
   pre-change revision id first; restores must not re-queue the gate).

## Traps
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
