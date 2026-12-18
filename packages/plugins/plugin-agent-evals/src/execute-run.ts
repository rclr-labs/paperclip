import type { ScenarioReport } from "@paperclipai/agent-evals-core";
import { concludeGate, GATE_MAX_DOLLARS } from "./gate.js";
import {
  createAnthropicJudge,
  DEFAULT_JUDGE_MODEL,
  notRunReport,
  runHeadless,
  runScenario,
  type EvalScenario,
  type ExecuteAttempt,
  type JudgeAttempt,
} from "@paperclipai/agent-evals-core";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { AwaitingApprovalError, createEvalAgents, type EvalAgents } from "./eval-agents.js";
import { createHeartbeatJudge } from "./heartbeat-judge.js";
import { createHeartbeatExecutor, heartbeatTierAvailability, type WaitForIssueRun } from "./heartbeat-tier.js";
import { EVALS_PROJECT_KEY } from "./manifest.js";
import { heartbeatAgentBundle, loadInstanceAgentBundle } from "./instance-bundle.js";
import { loadScenarioCatalog } from "./scenarios.js";
import { readInstructionSnapshot } from "./instruction-snapshot.js";
import { executeIssueRun } from "./issue-evals/execute-issue-run.js";
import { executeSampleRun } from "./issue-evals/sampler.js";
import { orderByPriority, type EvalRunRow, type EvalStore } from "./store.js";

export interface PluginEvalConfig {
  /** Opt-in per company; runs and imports are refused elsewhere. */
  enabled?: boolean;
  headlessEnabled?: boolean;
  judgeModel?: string;
  judgeApiKey?: unknown;
  maxDollarsPerRun?: number;
  /** Monthly cap (USD) on all eval spend in the company, separate from agent budgets (#13). */
  evalBudgetMonthlyUsd?: number;
}

export async function buildJudge(ctx: PluginContext, config: PluginEvalConfig, companyId: string): Promise<JudgeAttempt | undefined> {
  if (!config.judgeApiKey) return undefined;
  const apiKey = await ctx.secrets.resolve(config.judgeApiKey as Parameters<PluginContext["secrets"]["resolve"]>[0], {
    companyId,
    configPath: "judgeApiKey",
  });
  return createAnthropicJudge({
    apiKey,
    model: config.judgeModel || DEFAULT_JUDGE_MODEL,
    // Route judge traffic through the host's outbound HTTP client (capability http.outbound).
    fetch: ((url: string | URL | Request, init?: RequestInit) => ctx.http.fetch(String(url instanceof Request ? url.url : url), init)) as typeof globalThis.fetch,
    knownSecrets: [apiKey],
  });
}

/** Monthly eval budget when the company has not set one (#13). */
export const DEFAULT_EVAL_BUDGET_MONTHLY_USD = 50;

/** Execute one claimed run end to end; never throws (failures are recorded on the run). */
export async function executeRun(ctx: PluginContext, store: EvalStore, waitForIssueRun: WaitForIssueRun, run: EvalRunRow, bundledDir?: string): Promise<void> {
  // Layer 2 (#19): whole issues replayed in worktrees.
  // Online monitoring (#21): real completed issues scored without re-execution.
  if (run.kind === "issue" && run.trigger === "sample") return executeSampleRun(ctx, store, run, { waitForIssueRun });
  if (run.kind === "issue") return executeIssueRun(ctx, store, run, { waitForIssueRun });
  const config = (await ctx.config.get(run.company_id)) as PluginEvalConfig;
  let spent = 0;
  let evalAgents: EvalAgents | undefined;
  try {
    if (config.enabled !== true) throw new Error("Agent Evals is not enabled in this company");
    const monthlyBudget = config.evalBudgetMonthlyUsd ?? DEFAULT_EVAL_BUDGET_MONTHLY_USD;
    const left = monthlyBudget - await store.spentThisMonth(run.company_id);
    if (left <= 0) throw new Error(`the monthly eval budget of $${monthlyBudget} is spent; raise it in the plugin settings or wait for next month`);
    const maxDollars = Math.min(run.trigger === "gate" ? GATE_MAX_DOLLARS : config.maxDollarsPerRun ?? 5, left);
    const { scenarios } = await loadScenarioCatalog(store, run.company_id, bundledDir);
    // Most important first, so a capped run spends on what matters (#15).
    const order = orderByPriority(run.scenario_ids, await store.scenarioPriority(run.company_id, run.agent_id));
    const byId = new Map(scenarios.map((s) => [s.scenario.id, s.scenario]));
    const selected = order.flatMap((id) => byId.get(id) ?? []);
    const missing = run.scenario_ids.filter((id) => !selected.some((s) => s.id === id));
    if (selected.length === 0) throw new Error(`no matching scenarios (requested: ${run.scenario_ids.join(", ")})`);
    if (missing.length > 0) ctx.logger.warn("agent-evals: scenarios not found", { runId: run.id, missing });

    const source = await ctx.agents.get(run.agent_id, run.company_id);
    if (!source) throw new Error(`agent ${run.agent_id} not found in company ${run.company_id}`);
    // What this run judges; a later regressed gate offers the last good one back (#14).
    const snapshot = await readInstructionSnapshot(source as { adapterConfig?: Record<string, unknown> | null }).catch(() => null);
    if (snapshot) await store.setInstructionSnapshot(run.id, snapshot);
    const bundle = run.tier === "heartbeat"
      ? heartbeatAgentBundle(source as unknown as Parameters<typeof heartbeatAgentBundle>[0])
      : await loadInstanceAgentBundle(ctx, run.agent_id, run.company_id);
    let judge = await buildJudge(ctx, config, run.company_id);

    let execute: ExecuteAttempt;
    if (run.tier === "headless") {
      if (!config.headlessEnabled) throw new Error("headless tier is disabled in the plugin settings");
      execute = async (arm, scenario) => runHeadless(arm.bundle, { prompt: scenario.prompt, maxTurns: scenario.max_turns });
    } else {
      const availability = heartbeatTierAvailability(ctx);
      if (!availability.available) throw new Error(availability.reason);
      const project = await ctx.projects.managed.reconcile(EVALS_PROJECT_KEY, run.company_id);
      if (!project.projectId) throw new Error("could not create the Evals project for eval issues");
      // "nightly" (and any non-user requester) leaves the host's own attribution in place.
      const actorUserId = run.requested_by && run.requested_by !== "nightly" ? run.requested_by : undefined;
      evalAgents = createEvalAgents({ ctx, registry: store.evalAgents, companyId: run.company_id, responsibleUserId: actorUserId });
      const heartbeatScenarios = selected.filter((s) => s.tiers.includes("heartbeat"));
      const twins = await resolveEvalAgents(evalAgents, run.agent_id, source.name, bundle, heartbeatScenarios, onPersonalSubscription(source));
      const issueInput = { ctx, waitForIssueRun, companyId: run.company_id, projectId: project.projectId, actorUserId };
      execute = createHeartbeatExecutor({
        ...issueInput,
        agentFor: async (arm, scenario) => {
          if (arm.id === "with") return twins.withArm ?? run.agent_id;
          const twin = twins.ablated.get(scenario.id);
          if (!twin) throw new Error(`no ablated twin resolved for scenario ${scenario.id}`);
          return twin;
        },
      });
      // Rubric grading runs on the company's own AI connection through the Eval Judge, never an API key.
      const judgeAgentId = twins.judge;
      judge = judgeAgentId
        ? createHeartbeatJudge({ ...issueInput, judgeAgentId: async () => judgeAgentId, onCost: (cost) => { spent += cost; } })
        : undefined;
    }

    const knownCost = await store.costPerAttempt(run.company_id, run.agent_id);
    const reports: ScenarioReport[] = [];
    let capReached = false;
    for (const base of selected) {
      if (!base.tiers.includes(run.tier)) continue;
      const threshold = run.threshold_override == null ? base.threshold : Number(run.threshold_override);
      const scenario = { ...base, repeat: run.repeat_override || base.repeat, threshold };
      // Skip what cannot finish inside the cap rather than paying for half a verdict (#15).
      const expected = (knownCost[scenario.id] ?? 0) * scenario.repeat * 2;
      if (capReached || spent >= maxDollars || spent + expected > maxDollars) {
        capReached = true;
        const report = notRunReport(scenario);
        await store.saveResult(run.id, report, []);
        reports.push(report);
        continue;
      }
      let cut = false;
      const { report: judged, attempts } = await runScenario({
        scenario,
        bundle,
        judge,
        execute: async (arm, s, repetition) => {
          if (spent >= maxDollars) {
            cut = true;
            throw new Error(`budget of $${maxDollars} for this eval run reached`);
          }
          const trace = await execute(arm, s, repetition);
          spent += trace.usage.costUsd ?? 0;
          return trace;
        },
      });
      // A scenario the cap interrupted has too few attempts to judge: not run, not inconclusive.
      const report = cut ? notRunReport(scenario, attempts) : judged;
      if (cut) capReached = true;
      await store.saveResult(run.id, report, attempts);
      reports.push(report);
    }
    await store.finishRun(run.id, "completed", spent, null);
    await concludeGate(ctx, store, run, reports);
    await ctx.activity.log({
      companyId: run.company_id,
      message: `Agent eval run completed: ${selected.length} scenario(s), ${run.tier} tier`,
      entityType: "agent",
      entityId: run.agent_id,
      metadata: { runId: run.id, spentUsd: spent },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ctx.logger.error("agent-evals: run failed", { runId: run.id, error: message });
    await store.finishRun(run.id, "failed", spent, message);
  } finally {
    await evalAgents?.pauseResumed();
  }
}

/**
 * Resolve every eval agent a heartbeat run needs before any attempt runs, so a
 * company that requires board approval gets every pending hire in one run
 * (one approval round) instead of one per attempt.
 */
async function resolveEvalAgents(
  evalAgents: EvalAgents,
  agentId: string,
  agentName: string,
  bundle: ReturnType<typeof heartbeatAgentBundle>,
  scenarios: readonly EvalScenario[],
  copyForWithArm: boolean,
): Promise<{ ablated: Map<string, string>; judge: string | null; withArm: string | null }> {
  const ablated = new Map<string, string>();
  let judge: string | null = null;
  let withArm: string | null = null;
  const pending: string[] = [];
  const attempt = async (resolve: () => Promise<string>, onReady: (id: string) => void) => {
    try {
      onReady(await resolve());
    } catch (err) {
      if (err instanceof AwaitingApprovalError) pending.push(err.agentName);
      else throw err;
    }
  };
  if (copyForWithArm) {
    await attempt(() => evalAgents.replayTwin(agentId, agentName, bundle), (id) => { withArm = id; });
  }
  for (const scenario of scenarios) {
    await attempt(() => evalAgents.ablatedTwin(agentId, agentName, bundle, scenario), (id) => ablated.set(scenario.id, id));
  }
  if (scenarios.some((s) => s.checks.rubric.length > 0)) {
    await attempt(() => evalAgents.judge(agentId), (id) => { judge = id; });
  }
  if (pending.length > 0) {
    const names = [...new Set(pending)].map((n) => `"${n}"`).join(", ");
    throw new Error(`awaiting board approval for the eval agent(s) ${names}: approve the hire(s) in Approvals, then queue the run again`);
  }
  return { ablated, judge, withArm };
}

/**
 * An agent bound to one person's own subscription cannot run an eval issue for
 * the board user who queued it (the host refuses: "This credential is not
 * shared with the responsible user"). Its 'with' arm then runs on its full eval
 * copy, which the host hires on the team's shared subscription.
 */
function onPersonalSubscription(agent: unknown): boolean {
  const binding = (agent as { runtimeConfig?: { aiConnection?: { mode?: unknown } } | null }).runtimeConfig?.aiConnection;
  return binding?.mode === "delegated";
}
