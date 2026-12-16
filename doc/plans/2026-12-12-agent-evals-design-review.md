# Agent evals: design review (2026-12-12)

Review of what was built for agent evals (spec
`2026-11-11-agent-instruction-evals.md`, fork PR #6 merged, PRs #7 and #9 open)
against what the evals are meant to do. Decisions below were taken by Rafael in
a grilling session; they supersede the 2026-11-11 spec where they conflict.

## Goals

- **Purpose:** mainly a regression gate on agent changes (instructions, skills,
  model); secondarily production monitoring.
- **Success means:** verified outcome + cost, process adherence, and
  judge-scored quality.
- **Unit:** the issue, end to end (assignment to done, all heartbeats).
- **When:** before and after a change, nightly, and online.

## Verdict on what exists

The implementation is sound as **layer 1, "TDD for instructions"**: synthetic
pressure scenarios, `with` vs `ablated` arms, deterministic checks then an Opus
judge, admission verdicts (`admitted` / `decorative` / `regressed`). It does
not yet meet the goals because:

- nothing triggers it on an instruction/skill change (not in CI; plugin runs
  are manual, nightly re-runs only the latest headless run);
- real scenarios run at `repeat: 1, threshold: 1`, too noisy to block a change;
- the unit is one heartbeat on a synthetic prompt, not an issue end to end;
- nothing scores real production issues;
- heartbeat evals run in the agent's own company with no separation from real
  work (two clones stuck in `verifying`).

## Decisions

### Layer 1: instruction evals become the regression gate

- Triggered by the plugin when an agent's instruction or skill revision
  changes.
- **Apply, then auto-rollback** (revised 2026-12-13): plugins only see
  `agent.updated` after the fact and cannot block an update, so the gate runs
  on the `agent.updated` event and, on `regressed`, restores the previous
  revision automatically. Plugins cannot write agent revisions today
  (capabilities stop at pause/resume/clone), so this needs a new SDK
  capability to restore a revision; until it exists, the fallback is to pause
  the agent and notify. The regressed revision serves real work while the gate
  runs.
- Both arms, `repeat: 5`, `threshold: 0.8`.
- Spend cap **$25 per gate run**. Scenarios run in priority order; any not run
  are reported as `not run`, never counted as pass. Each agent's scenarios need
  a priority order (the cap fits ~5 scenarios at both arms × 5).
- Nightly run confirms post-change.

### Separation inside the real company

Evals stay in the agent's own company (realistic context), but:

- explicit `eval` marker on agents and issues (not name-based "… Copy");
- marked items hidden from the default board, org chart and dashboards, and
  excluded from metrics;
- eval spend charged to a separate eval budget.

### Layer 2: issue end-to-end evals (built in parallel with layer-1 debt)

- **Dataset:** real closed issues replayed against the repo at their base
  commit, plus synthetic issues on a fixture repo for known traps. All 11 Jacto
  roles in v1.
- **Verdict:** deterministic first (repo tests/build pass, required artifacts
  exist), then the judge checks each acceptance criterion of the issue. Never
  diff against the historical commit: a different correct solution must pass.
- **Process checks that fail the issue:** loops (same action repeated), missing
  handoff/status comment or wrong final state/assignee, cost above the role's
  per-issue ceiling. Turns, tokens and time are recorded only.
- **Environment:** fresh git worktree at the issue's base commit on the agentes VM
  (plugin worker), executed through the heartbeat tier with eval-marked
  twins; cleaned after the run. No containers on the Mac.

### Online monitoring

- Nightly automatic sample of real completed issues: **10%, minimum 1 per
  agent, capped at $10/night**, charged to the eval budget.
- Uses layer 2's acceptance-criteria judge and process checks (no golden, no
  re-execution).

## UI impact

Today's UI (Evals page + agent Evals tab) only knows instruction tests. It
must split into two layers: **Instruction tests** (current views plus the gate)
and **Issue evals** (layer 2 and online monitoring). Runs gain a `kind`
(`instruction` | `issue`) and a trigger (manual | gate | nightly | sample) so
each result view renders its own report shape. Online scores per agent fit a
dashboard widget. The agent tab shows the latest result of each layer.

## Work order

Layer-1 debt and layer 2 proceed in parallel.

Layer-1 debt:

1. Merge PRs #7 and #9.
2. Fix agents stuck in `verifying` after `agents.clone` (cause unknown,
   `failureCode: unclassified`).
3. Eval marker, hidden views, eval budget.
4. Wire the revision-change gate (apply then auto-rollback, $25 cap,
   priority order).
5. Re-run the Jacto scenarios at repeat 5 / 0.8.

Layer 2: curate real issues per role, synthetic trap issues, worktree replay
runner, verdict and process checks, then the nightly online sampler.

## Worker VM (confirmed 2026-12-16, #16)

The plugin worker runs on the **agentes** VM, container `pc-upstream-server-1`
(`paperclip-lab` was deleted on 2026-11-25). Layer 2 worktrees live there.

## Base branch

Eval work is stacked on `evals/main` (from PR #9's head `3263d6b9a7`, the line
production runs). Landing on fork master waits on PR #10 (decision pending).
