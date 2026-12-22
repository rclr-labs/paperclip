import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { type IssueCase } from "@paperclipai/agent-evals-core";
import { loadIssueCaseCatalog } from "../issue-cases.js";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { createEvalAgents, type EvalAgentRegistry } from "../eval-agents.js";
import { DEFAULT_EVAL_BUDGET_MONTHLY_USD, type PluginEvalConfig } from "../execute-run.js";
import { createHeartbeatJudge } from "../heartbeat-judge.js";
import { type WaitForIssueRun } from "../heartbeat-tier.js";
import { heartbeatAgentBundle } from "../instance-bundle.js";
import { EVALS_PROJECT_KEY } from "../manifest.js";
import { orderByPriority } from "../priority.js";
import type { EvalRunRow } from "../store.js";
import { replayIssueCase, type ExecResult, type ReplayDeps } from "./replay.js";
import type { CriterionVerdict } from "./verdict.js";

/** Issue-eval (layer 2) part of the store; see store.ts. */
export interface IssueRunStore {
  spentThisMonth(companyId: string): Promise<number>;
  listIssueCases(companyId: string): Promise<{ case_id: string; yaml: string }[]>;
  scenarioPriority(companyId: string, agentId: string): Promise<string[]>;
  saveIssueResult(runId: string, caseId: string, outcome: string, report: unknown): Promise<void>;
  finishRun(id: string, status: "completed" | "failed", spentUsd: number, error: string | null): Promise<void>;
  evalAgents: EvalAgentRegistry;
}

export interface IssueRunOptions {
  /** Test seam; defaults to the worktree replay runner. */
  replay?: typeof replayIssueCase;
  /** Needed for the Eval Judge; without it the criteria are not graded (inconclusive). */
  waitForIssueRun?: WaitForIssueRun;
  /** Override for tests; defaults to the plugin's bundled `issue-cases/`. */
  bundledIssueCasesDir?: string;
}

/**
 * Shell command on the worker host, in `cwd`. Non-zero exits are results, not errors.
 * A case's checks run as a developer would run them in that repo, so the server's own
 * `NODE_ENV=production` is dropped: under it `npm ci` skips devDependencies and React
 * loads its production build, where `act()` does not exist and every component test fails.
 */
export function hostExec(command: string, cwd: string, timeoutMs: number): Promise<ExecResult> {
  const { NODE_ENV: _serverNodeEnv, ...env } = process.env;
  return new Promise((resolve) => {
    execFile("/bin/sh", ["-c", command], { cwd, env, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      const output = `${stdout}${stderr}`;
      if (!err) return resolve({ exitCode: 0, output });
      const code = (err as { code?: unknown }).code;
      resolve({ exitCode: typeof code === "number" ? code : 1, output: `${output}${err.message}` });
    });
  });
}

const fileExists = (p: string) => fs.access(p).then(() => true, () => false);

/**
 * Execute a queued issue-eval run (kind `issue`): replay each case on the
 * agent's replay twin, in the agent's priority order, inside the run cap.
 * A case whose cost ceiling no longer fits is recorded as `not_run`.
 * Never throws; failures are recorded on the run.
 */
export async function executeIssueRun(ctx: PluginContext, store: IssueRunStore, run: EvalRunRow, opts: IssueRunOptions = {}): Promise<void> {
  const config = (await ctx.config.get(run.company_id)) as PluginEvalConfig;
  let spent = 0;
  let evalAgents: ReturnType<typeof createEvalAgents> | undefined;
  try {
    if (config.enabled !== true) throw new Error("Agent Evals is not enabled in this company");
    const monthlyBudget = config.evalBudgetMonthlyUsd ?? DEFAULT_EVAL_BUDGET_MONTHLY_USD;
    const left = monthlyBudget - await store.spentThisMonth(run.company_id);
    if (left <= 0) throw new Error(`the monthly eval budget of $${monthlyBudget} is spent; raise it in the plugin settings or wait for next month`);
    const maxDollars = Math.min(config.maxDollarsPerRun ?? 5, left);

    // Bundled synthetic cases (#18) plus the company's imported ones.
    const catalog = await loadIssueCaseCatalog(store, run.company_id, opts.bundledIssueCasesDir);
    for (const bad of catalog.invalid) ctx.logger.warn("agent-evals: unparseable issue case skipped", { caseId: bad.caseId, error: bad.error });
    const cases = new Map<string, IssueCase>(catalog.cases.map((c) => [c.issueCase.id, c.issueCase]));
    const order = orderByPriority(run.scenario_ids, await store.scenarioPriority(run.company_id, run.agent_id));
    const selected = order.flatMap((id) => cases.get(id) ?? []);
    if (selected.length === 0) throw new Error(`no matching issue cases (requested: ${run.scenario_ids.join(", ")})`);

    const source = await ctx.agents.get(run.agent_id, run.company_id);
    if (!source) throw new Error(`agent ${run.agent_id} not found in company ${run.company_id}`);
    const actorUserId = run.requested_by && run.requested_by !== "nightly" ? run.requested_by : undefined;
    evalAgents = createEvalAgents({ ctx, registry: store.evalAgents, companyId: run.company_id, responsibleUserId: actorUserId });
    const bundle = heartbeatAgentBundle(source as unknown as Parameters<typeof heartbeatAgentBundle>[0]);
    const twin = await evalAgents.replayTwin(run.agent_id, source.name, bundle);

    const judge = await buildCriteriaJudge(ctx, run, evalAgents, opts.waitForIssueRun, actorUserId, (cost) => { spent += cost; });
    const deps: ReplayDeps = { ctx, exec: hostExec, fileExists, judge, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: () => Date.now() };
    const replay = opts.replay ?? replayIssueCase;

    for (const issueCase of selected) {
      if (spent + issueCase.expect.cost_ceiling_usd > maxDollars) {
        await store.saveIssueResult(run.id, issueCase.id, "not_run", { outcome: "not_run", reason: `cost ceiling $${issueCase.expect.cost_ceiling_usd} does not fit the $${maxDollars} run cap` });
        continue;
      }
      try {
        const result = await replay(deps, { companyId: run.company_id, issueCase, agentId: twin, actorUserId });
        spent += result.verdict.recorded.costUsd;
        await store.saveIssueResult(run.id, issueCase.id, result.verdict.outcome, { ...result.verdict, issueId: result.issueId });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.logger.error("agent-evals: issue case failed to run", { runId: run.id, caseId: issueCase.id, error: message });
        await store.saveIssueResult(run.id, issueCase.id, "error", { outcome: "error", error: message });
      }
    }
    await store.finishRun(run.id, "completed", spent, null);
    await ctx.activity.log({
      companyId: run.company_id,
      message: `Issue eval run completed: ${selected.length} case(s)`,
      entityType: "agent",
      entityId: run.agent_id,
      metadata: { runId: run.id, spentUsd: spent },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ctx.logger.error("agent-evals: issue run failed", { runId: run.id, error: message });
    await store.finishRun(run.id, "failed", spent, message);
  } finally {
    await evalAgents?.pauseResumed();
  }
}

/** The company's Eval Judge grades each acceptance criterion on the evidence (no API key). */
export async function buildCriteriaJudge(
  ctx: PluginContext,
  run: EvalRunRow,
  evalAgents: ReturnType<typeof createEvalAgents>,
  waitForIssueRun: WaitForIssueRun | undefined,
  actorUserId: string | undefined,
  onCost: (cost: number) => void,
): Promise<ReplayDeps["judge"]> {
  if (!waitForIssueRun) return async () => null;
  const project = await ctx.projects.managed.reconcile(EVALS_PROJECT_KEY, run.company_id);
  if (!project.projectId) return async () => null;
  const judgeAgentId = await evalAgents.judge(run.agent_id);
  const heartbeatJudge = createHeartbeatJudge({
    ctx, waitForIssueRun, companyId: run.company_id, projectId: project.projectId, actorUserId,
    judgeAgentId: async () => judgeAgentId, onCost,
  });
  return async (issueCase, evidence): Promise<CriterionVerdict[] | null> => {
    const scenario = {
      id: issueCase.id,
      prompt: `${issueCase.issue.title}\n\n${issueCase.issue.description}`,
      checks: { hard: [], rubric: issueCase.acceptance_criteria },
    };
    const trace = { tier: "heartbeat", assistantText: evidence, finalText: evidence, toolCalls: [], skillsUsed: [], usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, exit: { ok: true } };
    try {
      const verdicts = await heartbeatJudge(trace as never, scenario as never);
      return verdicts.map((v) => ({ criterion: v.criterion, passed: v.passed, reason: v.reason }));
    } catch (err) {
      ctx.logger.warn("agent-evals: judge failed on an issue case", { caseId: issueCase.id, error: String(err) });
      return null;
    }
  };
}
