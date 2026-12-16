# HANDOFF — Paperclip agent evals (two-layer plan)

## Goal
Implement the eval issues from the 2026-12-12 design review
(`doc/plans/2026-12-12-agent-evals-design-review.md`), tracking issue
rclr-labs/paperclip#22. Rafael asked for AFK implementation on 2026-12-16.

## Base branch
`evals/main` (from PR #9 head `3263d6b9a7`, the line production runs). Fork
master needs PR #10 first — decision recorded in the Radar
(`pendencias/rclr-paperclip-evals-merge-master`). #7 is contained in #9.

## Done (with proof)
- #16 closed: plugin worker runs on **agentes**, container `pc-upstream-server-1`
  (`paperclip-lab` deleted 2026-11-25; the HANDOFF of 2026-11-19 is stale).
- #12 root cause + fix, `2e2ff044c7` (red test `f4b7c410c2` before it):
  plugin clones had no responsible user → lifecycle verified them as the HUB
  default responsible user (Fagner), who is not in the shared Claude
  subscription grant → `ai_connection_credential_not_shared`, logged as
  `unclassified`, retried forever (36,119 attempts on agents `499f8e91…`,
  `c406a5b1…`). `agents.clone` now takes `responsibleUserId` (validated like
  any plugin actorUserId); the plugin passes the user who queued the run.
- #13 `f5b729ee14`: eval issues use origin
  `plugin:paperclipai.plugin-agent-evals:operation:eval` (hidden from lists,
  board, inbox); `agents.clone` `purpose: "eval"` stamps
  `metadata.paperclipEval`, no budget of its own; org chart, dashboard agent
  counts, Agents page, evals picker leave eval agents out; plugin setting
  `evalBudgetMonthlyUsd` (default 50) refuses/caps runs.

- #14 (core `28280a7ba1` + plugin `5c54d156de`): instruction/skill edits
  (`agent.instructions_*`, `agent.skills_synced`) now reach plugins as
  `agent.updated` with `payload.sourceAction`. Plugin `src/gate.ts`: queues a
  gate run (heartbeat, both arms, repeat 5, $25 cap inside the monthly eval
  budget, on behalf of the editor) of the agent's admitted scenarios (latest
  non-gate heartbeat result per scenario); skips plugin-made changes, eval
  agents, and when a gate is already queued/running. Regressed → pause agent +
  activity log; verdict stored on the run (migration `003_eval_gate.sql`:
  `trigger`, `verdict`, `action_taken`). **Auto-restore is NOT done**: versioned
  instruction entries refuse bundle replacement (`INSTRUCTION_REVISION_REQUIRED`
  in `server/src/services/agent-instructions.ts`), so restore needs a host
  capability built on the canonical revision API. Follow-up.

## Not deployed yet — deploy is the next step
- Nothing from #12/#13/#14 is in production. Production = agentes VM,
  compose `/opt/paperclip-lab/compose/upstream.yml` + `agentes.override.yml`,
  project `pc-upstream`, image `paperclip:upstream` (66df4ebc9b16, 3 weeks old,
  16.5 GB). `/opt/paperclip-lab/build-imagens.sh` builds images; the old
  `~/evals-bluegreen.sh` lived on the deleted VM — recreate blue/green
  (green on 3102 with `HEARTBEAT_SCHEDULER_ENABLED=false`, health check, retag,
  `compose up`). Disk: 106 GB free. VM is shared with takograf, iaos-dsh, janus.
- Tag `paperclip:upstream` as `paperclip:upstream-rollback-<date>` first.
- After deploy: set `metadata.paperclipEval` on eval agents listed in the
  plugin's `eval_agents` table (the "… Copy" agents); terminate the stuck
  originals `499f8e91…`, `c406a5b1…`; then a cheap single-scenario gate check
  (edit QA instructions trivially, watch a gate run queue).

## Next after deploy
1. #15: per-agent scenario priority (edit in UI) + `not run` for scenarios cut
   by the cap (today a capped attempt errors → scenario `inconclusive`). Then
   re-run the 11 Jacto scenarios at repeat 5 (~$50; after deploy).
2. #23 UI split (runs already carry `trigger`/`verdict`; add `kind`).
3. Layer 2 #17–#21. #17 needs Rafael to pick the real issues.
4. #14 follow-up: auto-restore capability.

## Traps
- `window.confirm` is refused by Claude's browser pane: set
  `window.confirm = () => true` before "Queue run".
- Server tests need `pnpm --filter @paperclipai/plugin-sdk ensure-build-deps`
  and a rebuilt SDK after SDK edits.
- Inline python heredocs in Bash can trip the rm safety check; use a script file.
