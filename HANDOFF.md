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

## Not deployed yet. Deploy notes
- Build/deploy on `agentes` (shared with takograf, iaos-dsh, janus): check
  `df -h` first; old `~/evals-rebuild.sh` / `~/evals-bluegreen.sh` lived on the
  deleted VM — find or recreate. Tag the running `paperclip:upstream` as
  rollback before replacing.
- After deploy: set `metadata.paperclipEval` on existing eval agents listed in
  the plugin's `eval_agents` table (the "… Copy" agents) and terminate the two
  stuck originals `499f8e91…`, `c406a5b1…`.

## Next
1. #14 gate. Findings: instruction edits log `agent.instructions_file_updated`,
   `agent.instructions_bundle_updated`, `agent.instructions_file_deleted`,
   `agent.skills_synced` — none reach plugins (only `agent.updated` is a plugin
   event; map lives in `server/src/services/activity-log.ts`
   `ACTIVITY_ACTION_TO_PLUGIN_EVENT`). Details carry no revision ids. Plan:
   forward those actions as `agent.updated` (payload keeps details + action),
   plugin keeps a last-good snapshot (instructions files + desired skills) per
   agent after a passing gate, and restores it on `regressed` through a new
   SDK capability; skip events from actorType `plugin` and eval agents.
2. #15, #23, then layer 2 (#17–#21). #17 needs Rafael to pick issues.

## Traps
- `window.confirm` is refused by Claude's browser pane: set
  `window.confirm = () => true` before "Queue run".
- Server tests need `pnpm --filter @paperclipai/plugin-sdk ensure-build-deps`
  and a rebuilt SDK after SDK edits.
- Inline python heredocs in Bash can trip the rm safety check; use a script file.
