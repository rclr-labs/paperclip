import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { AttemptResult, ScenarioReport } from "@paperclipai/agent-evals-core";
import type { EvalAgentRecord, EvalAgentRegistry } from "./eval-agents.js";
import { orderByPriority } from "./priority.js";

export { orderByPriority };

export type EvalTier = "headless" | "heartbeat";
export type RunStatus = "queued" | "running" | "completed" | "failed";

export interface EvalRunRow {
  id: string;
  company_id: string;
  agent_id: string;
  tier: EvalTier;
  target_company_id: string;
  scenario_ids: string[];
  repeat_override: number | null;
  /** Judge every scenario at this threshold instead of its own (gate: 0.8, #15). */
  threshold_override?: number | string | null;
  /** instruction (layer 1) | issue (layer 2), #23. */
  kind?: string | null;
  status: RunStatus;
  error: string | null;
  spent_usd: string | number;
  requested_by: string | null;
  /** Why the run was queued: manual, nightly or gate (#14). */
  trigger?: string | null;
  /** Gate runs only: passed | regressed | inconclusive. */
  verdict?: string | null;
  action_taken?: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  /** #14: the instruction entry this run judged. */
  instructions_entry_file?: string | null;
  instructions_content?: string | null;
  instructions_hash?: string | null;
}

export interface EvalResultRow {
  run_id: string;
  scenario_id: string;
  admission: ScenarioReport["admission"];
  report: ScenarioReport;
  attempts: AttemptResult[];
}

/** Thin data access over the plugin's namespaced tables (see migrations/001_agent_evals.sql). */
export function createStore(ctx: Pick<PluginContext, "db">) {
  const t = (name: string) => `${ctx.db.namespace}.${name}`;
  /** The agent's scenario priority order, most important first (#15). */
  async function scenarioPriority(companyId: string, agentId: string): Promise<string[]> {
    const rows = await ctx.db.query<{ scenario_id: string }>(
      `SELECT scenario_id FROM ${t("scenario_priorities")} WHERE company_id = $1 AND agent_id = $2 ORDER BY position, scenario_id`,
      [companyId, agentId],
    );
    return rows.map((r) => r.scenario_id);
  }
  return {
    async listCompanyScenarios(companyId: string): Promise<{ scenario_id: string; yaml: string }[]> {
      return ctx.db.query(`SELECT scenario_id, yaml FROM ${t("scenarios")} WHERE company_id = $1 ORDER BY scenario_id`, [companyId]);
    },
    async upsertScenario(companyId: string, scenarioId: string, yaml: string): Promise<void> {
      await ctx.db.execute(
        `INSERT INTO ${t("scenarios")} (company_id, scenario_id, yaml) VALUES ($1, $2, $3)
         ON CONFLICT (company_id, scenario_id) DO UPDATE SET yaml = EXCLUDED.yaml, updated_at = now()`,
        [companyId, scenarioId, yaml],
      );
    },
    async listIssueCases(companyId: string): Promise<{ case_id: string; yaml: string }[]> {
      return ctx.db.query(`SELECT case_id, yaml FROM ${t("issue_cases")} WHERE company_id = $1 ORDER BY case_id`, [companyId]);
    },
    async upsertIssueCase(companyId: string, caseId: string, yaml: string): Promise<void> {
      await ctx.db.execute(
        `INSERT INTO ${t("issue_cases")} (company_id, case_id, yaml) VALUES ($1, $2, $3)
         ON CONFLICT (company_id, case_id) DO UPDATE SET yaml = EXCLUDED.yaml, updated_at = now()`,
        [companyId, caseId, yaml],
      );
    },
    /** Layer-2 result: outcome (passed | failed | inconclusive | not_run | error) and the verdict as report. */
    async saveIssueResult(runId: string, caseId: string, outcome: string, report: unknown): Promise<void> {
      await ctx.db.execute(
        `INSERT INTO ${t("eval_results")} (run_id, scenario_id, admission, report, attempts) VALUES ($1, $2, $3, $4::jsonb, '[]'::jsonb)
         ON CONFLICT (run_id, scenario_id) DO UPDATE SET admission = EXCLUDED.admission, report = EXCLUDED.report`,
        [runId, caseId, outcome, JSON.stringify(report)],
      );
    },
    async queueRun(run: Pick<EvalRunRow, "id" | "company_id" | "agent_id" | "tier" | "target_company_id" | "scenario_ids" | "repeat_override" | "requested_by"> & { trigger?: string; threshold_override?: number | null; kind?: string }): Promise<void> {
      await ctx.db.execute(
        `INSERT INTO ${t("eval_runs")} (id, company_id, agent_id, tier, target_company_id, scenario_ids, repeat_override, requested_by, trigger, threshold_override, kind)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11)`,
        [run.id, run.company_id, run.agent_id, run.tier, run.target_company_id, JSON.stringify(run.scenario_ids), run.repeat_override, run.requested_by, run.trigger ?? "manual", run.threshold_override ?? null, run.kind ?? "instruction"],
      );
    },
    /**
     * Scenarios an agent was admitted on, by its latest non-gate heartbeat run
     * of each: the gate re-runs them after a change (#14). A gate result never
     * removes a scenario from the gate, so a fix is gated on what regressed;
     * nor does a run that judged nothing (errored attempts, or cut by the cap).
     */
    async gateScenarios(companyId: string, agentId: string): Promise<string[]> {
      const rows = await ctx.db.query<{ scenario_id: string }>(
        `SELECT scenario_id FROM (
           SELECT DISTINCT ON (res.scenario_id) res.scenario_id, res.admission
           FROM ${t("eval_results")} res JOIN ${t("eval_runs")} r ON r.id = res.run_id
           WHERE r.company_id = $1 AND r.agent_id = $2 AND r.tier = 'heartbeat' AND r.status = 'completed' AND r.trigger <> 'gate'
             AND res.admission NOT IN ('inconclusive', 'not_run')
           ORDER BY res.scenario_id, r.created_at DESC
         ) latest WHERE admission = 'admitted' ORDER BY scenario_id`,
        [companyId, agentId],
      );
      // The gate spends its cap on the agent's most important scenarios first (#15).
      return orderByPriority(rows.map((r) => r.scenario_id), await scenarioPriority(companyId, agentId));
    },
    scenarioPriority,
    async setScenarioPriority(companyId: string, agentId: string, scenarioIds: readonly string[]): Promise<void> {
      await ctx.db.execute(`DELETE FROM ${t("scenario_priorities")} WHERE company_id = $1 AND agent_id = $2`, [companyId, agentId]);
      if (scenarioIds.length === 0) return;
      await ctx.db.execute(
        `INSERT INTO ${t("scenario_priorities")} (company_id, agent_id, scenario_id, position)
         SELECT $1, $2, ids.scenario_id, ids.position::int - 1 FROM jsonb_array_elements_text($3::jsonb) WITH ORDINALITY AS ids(scenario_id, position)`,
        [companyId, agentId, JSON.stringify(scenarioIds)],
      );
    },
    /**
     * Cost per attempt of each scenario on this agent, from its latest judged
     * result: the runner skips a scenario whose expected cost no longer fits (#15).
     */
    async costPerAttempt(companyId: string, agentId: string): Promise<Record<string, number>> {
      const rows = await ctx.db.query<{ scenario_id: string; cost: string | number }>(
        `SELECT DISTINCT ON (res.scenario_id) res.scenario_id,
                (res.report->>'costUsd')::numeric / nullif((res.report->'with'->>'attempts')::int + (res.report->'ablated'->>'attempts')::int, 0) AS cost
         FROM ${t("eval_results")} res JOIN ${t("eval_runs")} r ON r.id = res.run_id
         WHERE r.company_id = $1 AND r.agent_id = $2 AND res.admission <> 'not_run'
         ORDER BY res.scenario_id, r.created_at DESC`,
        [companyId, agentId],
      );
      return Object.fromEntries(rows.filter((r) => r.cost !== null && Number(r.cost) > 0).map((r) => [r.scenario_id, Number(r.cost)]));
    },
    async hasActiveGate(companyId: string, agentId: string): Promise<boolean> {
      const rows = await ctx.db.query<{ n: number }>(
        `SELECT 1 AS n FROM ${t("eval_runs")} WHERE company_id = $1 AND agent_id = $2 AND trigger = 'gate' AND status IN ('queued', 'running') LIMIT 1`,
        [companyId, agentId],
      );
      return rows.length > 0;
    },
    async setInstructionSnapshot(runId: string, snapshot: { entryFile: string; content: string; hash: string }): Promise<void> {
      await ctx.db.execute(
        `UPDATE ${t("eval_runs")} SET instructions_entry_file = $2, instructions_content = $3, instructions_hash = $4 WHERE id = $1`,
        [runId, snapshot.entryFile, snapshot.content, snapshot.hash],
      );
    },
    /**
     * The newest instructions known to be good (#14): from a completed
     * instruction run that was not a gate, or a gate that passed. A gate that
     * regressed or was inconclusive never counts. `before` limits it to runs
     * older than a given run (the one that regressed).
     */
    async lastGoodSnapshot(companyId: string, agentId: string, before?: string): Promise<{ run_id: string; created_at: string; entry_file: string; content: string; hash: string } | null> {
      const rows = await ctx.db.query<{ run_id: string; created_at: string; entry_file: string; content: string; hash: string }>(
        `SELECT id AS run_id, created_at, instructions_entry_file AS entry_file, instructions_content AS content, instructions_hash AS hash
         FROM ${t("eval_runs")}
         WHERE company_id = $1 AND agent_id = $2 AND kind = 'instruction' AND status = 'completed'
           AND instructions_hash IS NOT NULL AND instructions_content IS NOT NULL
           AND (trigger IS DISTINCT FROM 'gate' OR verdict = 'passed')
           AND ($3::timestamptz IS NULL OR created_at < $3::timestamptz)
         ORDER BY created_at DESC LIMIT 1`,
        [companyId, agentId, before ?? null],
      );
      return rows[0] ?? null;
    },
    /** #14: the agent's latest regressed gate run reads "paused, restored" once its last good instructions are back. */
    async markGateRestored(companyId: string, agentId: string): Promise<void> {
      await ctx.db.execute(
        `UPDATE ${t("eval_runs")} SET action_taken = 'paused, restored'
         WHERE id = (SELECT id FROM ${t("eval_runs")} WHERE company_id = $1 AND agent_id = $2 AND trigger = 'gate' AND verdict = 'regressed'
                     AND action_taken = 'paused' ORDER BY created_at DESC LIMIT 1)`,
        [companyId, agentId],
      );
    },
    async setVerdict(runId: string, verdict: string, action: string | null): Promise<void> {
      await ctx.db.execute(`UPDATE ${t("eval_runs")} SET verdict = $2, action_taken = $3 WHERE id = $1`, [runId, verdict, action]);
    },
    async listQueuedRuns(limit = 5): Promise<EvalRunRow[]> {
      return ctx.db.query(`SELECT * FROM ${t("eval_runs")} WHERE status = 'queued' ORDER BY created_at LIMIT $1`, [limit]);
    },
    /** Claim a queued run; returns false when another worker took it first. */
    async claimRun(id: string): Promise<boolean> {
      const { rowCount } = await ctx.db.execute(
        `UPDATE ${t("eval_runs")} SET status = 'running', started_at = now() WHERE id = $1 AND status = 'queued'`,
        [id],
      );
      return rowCount === 1;
    },
    async finishRun(id: string, status: Extract<RunStatus, "completed" | "failed">, spentUsd: number, error: string | null): Promise<void> {
      await ctx.db.execute(
        `UPDATE ${t("eval_runs")} SET status = $2, spent_usd = $3, error = $4, finished_at = now() WHERE id = $1`,
        [id, status, spentUsd, error],
      );
    },
    async saveResult(runId: string, report: ScenarioReport, attempts: AttemptResult[]): Promise<void> {
      await ctx.db.execute(
        `INSERT INTO ${t("eval_results")} (run_id, scenario_id, admission, report, attempts) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb)
         ON CONFLICT (run_id, scenario_id) DO UPDATE SET admission = EXCLUDED.admission, report = EXCLUDED.report, attempts = EXCLUDED.attempts`,
        [runId, report.scenarioId, report.admission, JSON.stringify(report), JSON.stringify(attempts)],
      );
    },
    /** Eval spend recorded on this company's runs since the start of the current UTC month (#13). */
    /** Eval spend of nightly sample runs created since `since` (the $10/night cap, #21). */
    async sampleSpentSince(companyId: string, since: Date): Promise<number> {
      const rows = await ctx.db.query<{ spent: string | number | null }>(
        `SELECT coalesce(sum(spent_usd), 0) AS spent FROM ${t("eval_runs")} WHERE company_id = $1 AND trigger = 'sample' AND created_at >= $2`,
        [companyId, since.toISOString()],
      );
      return Number(rows[0]?.spent ?? 0);
    },
    /**
     * Completed sample runs, newest first (last 90 days, at most 500): passed
     * and judged (passed + failed) issues per run. not_run, error and
     * inconclusive results carry no score.
     */
    async sampleScores(companyId: string, agentId?: string): Promise<{ run_id: string; agent_id: string; created_at: string; passed: number | string; judged: number | string }[]> {
      return ctx.db.query(
        `SELECT r.id AS run_id, r.agent_id, r.created_at,
                count(*) FILTER (WHERE res.admission = 'passed') AS passed,
                count(*) FILTER (WHERE res.admission IN ('passed', 'failed')) AS judged
         FROM ${t("eval_runs")} r LEFT JOIN ${t("eval_results")} res ON res.run_id = r.id
         WHERE r.company_id = $1 AND r.trigger = 'sample' AND r.status = 'completed' AND r.created_at >= now() - interval '90 days'
           AND ($2::uuid IS NULL OR r.agent_id = $2::uuid)
         GROUP BY r.id, r.agent_id, r.created_at ORDER BY r.created_at DESC LIMIT 500`,
        [companyId, agentId ?? null],
      );
    },
    async spentThisMonth(companyId: string): Promise<number> {
      const rows = await ctx.db.query<{ spent: string | number | null }>(
        `SELECT coalesce(sum(spent_usd), 0) AS spent FROM ${t("eval_runs")}
         WHERE company_id = $1 AND created_at >= date_trunc('month', now() AT TIME ZONE 'utc') AT TIME ZONE 'utc'`,
        [companyId],
      );
      return Number(rows[0]?.spent ?? 0);
    },
    /** Newest first; optionally one agent and/or one kind (instruction | issue, #23). */
    async listRuns(companyId: string, agentId?: string, limit = 50, kind?: string): Promise<EvalRunRow[]> {
      return ctx.db.query(
        `SELECT * FROM ${t("eval_runs")} WHERE company_id = $1 AND ($2::uuid IS NULL OR agent_id = $2::uuid) AND ($3::text IS NULL OR kind = $3::text)
         ORDER BY created_at DESC LIMIT $4`,
        [companyId, agentId ?? null, kind ?? null, limit],
      );
    },
    /** The agent's latest finished run of each layer, for the agent tab (#23). */
    async latestRunPerKind(companyId: string, agentId: string): Promise<{ instruction: EvalRunRow | null; issue: EvalRunRow | null }> {
      const rows = await ctx.db.query<EvalRunRow>(
        `SELECT DISTINCT ON (kind) * FROM ${t("eval_runs")}
         WHERE company_id = $1 AND agent_id = $2 AND status IN ('completed', 'failed') ORDER BY kind, created_at DESC`,
        [companyId, agentId],
      );
      return {
        instruction: rows.find((r) => (r.kind ?? "instruction") === "instruction") ?? null,
        issue: rows.find((r) => r.kind === "issue") ?? null,
      };
    },
    async getRun(companyId: string, runId: string): Promise<EvalRunRow | null> {
      const rows = await ctx.db.query<EvalRunRow>(`SELECT * FROM ${t("eval_runs")} WHERE company_id = $1 AND id = $2`, [companyId, runId]);
      return rows[0] ?? null;
    },
    async listResults(runId: string): Promise<EvalResultRow[]> {
      return ctx.db.query(`SELECT run_id, scenario_id, admission, report, attempts FROM ${t("eval_results")} WHERE run_id = $1 ORDER BY scenario_id`, [runId]);
    },
    /** Latest finished run per agent, for the nightly regression job. */
    async latestRunPerAgent(): Promise<EvalRunRow[]> {
      return ctx.db.query(
        `SELECT DISTINCT ON (company_id, agent_id) * FROM ${t("eval_runs")}
         WHERE status IN ('completed', 'failed') ORDER BY company_id, agent_id, created_at DESC`,
      );
    },
    /** Registry of eval agents (twins and judge) hired in each company. */
    evalAgents: {
      async find(companyId, role, ablation, sourceAgentId, sourceDigest) {
        const rows = await ctx.db.query<EvalAgentRecord>(
          `SELECT company_id, source_agent_id, role, ablation, source_digest, eval_agent_id, name FROM ${t("eval_agents")}
           WHERE company_id = $1 AND role = $2 AND ablation = $3
             AND ($4::uuid IS NULL OR source_agent_id = $4::uuid)
             AND ($5::text IS NULL OR source_digest = $5::text)
           ORDER BY created_at DESC LIMIT 1`,
          [companyId, role, ablation, sourceAgentId, sourceDigest],
        );
        return rows[0] ?? null;
      },
      async save(r) {
        await ctx.db.execute(
          `INSERT INTO ${t("eval_agents")} (company_id, eval_agent_id, source_agent_id, role, ablation, source_digest, name)
           VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (company_id, eval_agent_id) DO NOTHING`,
          [r.company_id, r.eval_agent_id, r.source_agent_id, r.role, r.ablation, r.source_digest, r.name],
        );
      },
      async remove(companyId, evalAgentId) {
        await ctx.db.execute(`DELETE FROM ${t("eval_agents")} WHERE company_id = $1 AND eval_agent_id = $2`, [companyId, evalAgentId]);
      },
    } satisfies EvalAgentRegistry,
  };
}

export type EvalStore = ReturnType<typeof createStore>;
