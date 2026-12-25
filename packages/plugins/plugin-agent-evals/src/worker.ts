import { onAgentUpdated, gateRestore } from "./gate.js";
import { randomUUID } from "node:crypto";
import { IssueCaseParseError, parseIssueCase, parseScenario, ScenarioParseError } from "@paperclipai/agent-evals-core";
import { loadIssueCaseCatalog } from "./issue-cases.js";
import { queueNightlySample } from "./issue-evals/sampler.js";
import { definePlugin, runWorker, type PluginContext } from "@paperclipai/plugin-sdk";
import { executeRun, type PluginEvalConfig } from "./execute-run.js";
import { createRunWaiter, heartbeatTierAvailability, type WaitForIssueRun } from "./heartbeat-tier.js";
import { JOB_NIGHTLY, JOB_RUN_QUEUED } from "./manifest.js";
import { loadScenarioCatalog } from "./scenarios.js";
import { createStore, type EvalStore, type EvalTier } from "./store.js";
import { withReplayRules } from "./issue-evals/replay-rules.js";

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${name} is required`);
  return value.trim();
}

/** Issues this plugin created (eval issues, judge issues). */
const PLUGIN_ORIGIN_PREFIX = "plugin:paperclipai.plugin-agent-evals";

export const NOT_ENABLED_MESSAGE =
  "Agent Evals is not enabled in this company: turn on \"Enable in this company\" in the plugin settings for this company first";

/** Throws unless the company opted in; eval runs hire agents and spend budgets, so the default is off. */
async function requireCompanyEnabled(ctx: PluginContext, companyId: string): Promise<PluginEvalConfig> {
  const config = (await ctx.config.get(companyId)) as PluginEvalConfig;
  if (config.enabled !== true) throw new Error(NOT_ENABLED_MESSAGE);
  return config;
}

export interface WorkerDeps {
  /** Override for tests; defaults to the plugin's bundled `scenarios/`. */
  bundledScenariosDir?: string;
  /** Override for tests; defaults to the plugin's bundled `issue-cases/`. */
  bundledIssueCasesDir?: string;
}

export function registerAgentEvals(ctx: PluginContext, deps: WorkerDeps = {}): { store: EvalStore; waitForIssueRun: WaitForIssueRun } {
  const store = createStore(ctx);
  const waitForIssueRun = createRunWaiter(ctx);
  let draining = false;

  // Regression gate (#14): instruction, skill and config changes arrive as agent.updated.
  ctx.events.on("agent.updated", async (event) => {
    try {
      await onAgentUpdated(ctx, store, event);
    } catch (err) {
      ctx.logger.warn("agent-evals: gate not queued", { agentId: event.entityId, error: err instanceof Error ? err.message : String(err) });
    }
  });

  async function drainQueue(): Promise<number> {
    if (draining) return 0; // the queue job fires every 5 minutes; runs can take longer
    draining = true;
    let executed = 0;
    try {
      for (const run of await store.listQueuedRuns()) {
        if (!(await store.claimRun(run.id))) continue;
        await executeRun(ctx, store, waitForIssueRun, run, deps.bundledScenariosDir);
        executed++;
      }
    } finally {
      draining = false;
    }
    return executed;
  }

  ctx.data.register("overview", async (params) => {
    const companyId = requireString(params.companyId, "companyId");
    const config = (await ctx.config.get(companyId)) as PluginEvalConfig;
    if (config.enabled !== true) return { enabled: false, reason: NOT_ENABLED_MESSAGE };
    const { scenarios, invalid } = await loadScenarioCatalog(store, companyId, deps.bundledScenariosDir);
    const heartbeat = heartbeatTierAvailability(ctx);
    return {
      enabled: true,
      scenarios: scenarios.map((s) => ({
        id: s.scenario.id,
        description: s.scenario.description ?? null,
        source: s.source,
        target: s.scenario.target,
        tiers: s.scenario.tiers,
        ablate: s.scenario.ablate,
        repeat: s.scenario.repeat,
        pressures: s.scenario.pressures,
      })),
      invalidScenarios: invalid,
      tiers: {
        headless: config.headlessEnabled ? { available: true } : { available: false, reason: "Disabled in plugin settings (needs the Claude CLI on the worker host)." },
        heartbeat,
      },
      judge: config.judgeApiKey ? { enabled: true, model: config.judgeModel ?? "claude-opus-5-5" } : { enabled: false },
    };
  });

  ctx.data.register("agents", async (params) => {
    const companyId = requireString(params.companyId, "companyId");
    const agents = await ctx.agents.list({ companyId });
    // Eval agents (twins, the judge) are never eval targets themselves (#13).
    const team = agents.filter((a) => !((a as { metadata?: Record<string, unknown> | null }).metadata ?? {})["paperclipEval"]);
    return { agents: team.map((a) => ({ id: a.id, name: a.name, role: a.role, title: a.title ?? null })) };
  });

  ctx.data.register("runs", async (params) => {
    const companyId = requireString(params.companyId, "companyId");
    const agentId = typeof params.agentId === "string" && params.agentId ? params.agentId : undefined;
    const kind = params.kind === "instruction" || params.kind === "issue" ? params.kind : undefined;
    return { runs: await store.listRuns(companyId, agentId, 50, kind) };
  });

  ctx.data.register("agent-summary", async (params) => {
    const companyId = requireString(params.companyId, "companyId");
    return store.latestRunPerKind(companyId, requireString(params.agentId, "agentId"));
  });

  ctx.data.register("run", async (params) => {
    const companyId = requireString(params.companyId, "companyId");
    const run = await store.getRun(companyId, requireString(params.runId, "runId"));
    if (!run) return { run: null, results: [] };
    return { run, results: await store.listResults(run.id) };
  });

  // #14: what the Restore button of a regressed gate run would put back.
  ctx.data.register("gate-restore", async (params) => {
    const companyId = requireString(params.companyId, "companyId");
    return gateRestore(store, companyId, requireString(params.runId, "runId"));
  });

  ctx.data.register("scenario-priority", async (params) => {
    const companyId = requireString(params.companyId, "companyId");
    return { scenarioIds: await store.scenarioPriority(companyId, requireString(params.agentId, "agentId")) };
  });

  ctx.actions.register("set-scenario-priority", async (params) => {
    const companyId = requireString(params.companyId, "companyId");
    await requireCompanyEnabled(ctx, companyId);
    const agentId = requireString(params.agentId, "agentId");
    const raw = Array.isArray(params.scenarioIds) ? params.scenarioIds : [];
    const scenarioIds = [...new Set(raw.filter((s): s is string => typeof s === "string" && s.length > 0))];
    await store.setScenarioPriority(companyId, agentId, scenarioIds);
    return { ok: true, scenarioIds };
  });

  ctx.data.register("issue-cases", async (params) => {
    const companyId = requireString(params.companyId, "companyId");
    const catalog = await loadIssueCaseCatalog(store, companyId, deps.bundledIssueCasesDir);
    const cases = catalog.cases.map(({ issueCase: c, source }) => ({
      id: c.id, source, kind: c.kind, role: c.role, title: c.issue.title, description: c.issue.description, sourceIssue: c.source_issue ?? null, trap: c.trap ?? null,
      project: c.repo.project, baseCommit: c.repo.base_commit, criteria: c.acceptance_criteria, requiredArtifacts: c.required_artifacts,
      checks: c.checks.commands.length, costCeilingUsd: c.expect.cost_ceiling_usd,
    }));
    return { cases, invalid: catalog.invalid };
  });

  /** Completed real issues to curate into replay cases (#17, #23); eval issues never qualify. */
  ctx.data.register("closed-issues", async (params) => {
    const companyId = requireString(params.companyId, "companyId");
    const agentId = typeof params.agentId === "string" && params.agentId ? params.agentId : undefined;
    const issues = await ctx.issues.list({ companyId, status: "done", ...(agentId ? { assigneeAgentId: agentId } : {}), limit: 100 });
    return {
      issues: issues
        .filter((i) => !String(i.originKind ?? "").startsWith(PLUGIN_ORIGIN_PREFIX))
        .map((i) => ({
          id: i.id, identifier: i.identifier ?? null, title: i.title, description: i.description ?? "",
          projectId: i.projectId ?? null, assigneeAgentId: i.assigneeAgentId ?? null, completedAt: i.completedAt ?? null,
        })),
    };
  });

  ctx.actions.register("create-replay-case", async (params) => {
    const companyId = requireString(params.companyId, "companyId");
    await requireCompanyEnabled(ctx, companyId);
    const issue = await ctx.issues.get(requireString(params.issueId, "issueId"), companyId);
    if (!issue) throw new Error("issue not found in this company");
    const strings = (v: unknown) => (Array.isArray(v) ? v : []).filter((s): s is string => typeof s === "string").map((s) => s.trim()).filter(Boolean);
    const source = issue.identifier ?? issue.id;
    const draft = {
      id: `replay-${source.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")}`,
      kind: "replay",
      role: typeof params.role === "string" ? params.role.trim() : "",
      source_issue: source,
      repo: { project: typeof params.project === "string" ? params.project.trim() : "", base_commit: typeof params.baseCommit === "string" ? params.baseCommit.trim() : "" },
      issue: { title: issue.title, description: withReplayRules(issue.description?.trim() || issue.title, source) },
      acceptance_criteria: strings(params.acceptanceCriteria),
      required_artifacts: strings(params.requiredArtifacts),
      checks: { commands: strings(params.checks) },
      expect: { cost_ceiling_usd: typeof params.costCeilingUsd === "number" ? params.costCeilingUsd : 0 },
    };
    // JSON is YAML: stored and parsed like an imported case.
    const yaml = JSON.stringify(draft, null, 2);
    try {
      const issueCase = parseIssueCase(yaml, draft.id);
      await store.upsertIssueCase(companyId, issueCase.id, yaml);
      return { ok: true, caseId: issueCase.id };
    } catch (err) {
      if (err instanceof IssueCaseParseError) return { ok: false, error: err.message, issues: err.issues };
      throw err;
    }
  });

  ctx.actions.register("import-issue-case", async (params) => {
    const companyId = requireString(params.companyId, "companyId");
    await requireCompanyEnabled(ctx, companyId);
    const yaml = requireString(params.yaml, "yaml");
    try {
      const issueCase = parseIssueCase(yaml, "imported");
      await store.upsertIssueCase(companyId, issueCase.id, yaml);
      return { ok: true, caseId: issueCase.id };
    } catch (err) {
      if (err instanceof IssueCaseParseError) return { ok: false, error: err.message, issues: err.issues };
      throw err;
    }
  });

  ctx.actions.register("queue-issue-run", async (params, context) => {
    const companyId = requireString(params.companyId, "companyId");
    await requireCompanyEnabled(ctx, companyId);
    const agentId = requireString(params.agentId, "agentId");
    const caseIds = Array.isArray(params.caseIds) ? params.caseIds.filter((s): s is string => typeof s === "string") : [];
    if (caseIds.length === 0) throw new Error("pick at least one issue case");
    if (params.confirmSpend !== true) {
      throw new Error("confirm that this run creates eval issues in isolated worktrees and spends from the monthly eval budget");
    }
    const agent = await ctx.agents.get(agentId, companyId);
    if (!agent) throw new Error("agent not found in this company");
    const id = randomUUID();
    await store.queueRun({
      id, company_id: companyId, agent_id: agentId, tier: "heartbeat", target_company_id: companyId,
      scenario_ids: caseIds, repeat_override: null,
      requested_by: (context as { actor?: { userId?: string | null } } | undefined)?.actor?.userId ?? null,
      kind: "issue",
    });
    await ctx.activity.log({
      companyId, message: `Queued issue eval run (${caseIds.length} case(s))`, entityType: "agent", entityId: agentId, metadata: { runId: id },
    });
    return { ok: true, runId: id };
  });

  ctx.actions.register("import-scenario", async (params) => {
    const companyId = requireString(params.companyId, "companyId");
    await requireCompanyEnabled(ctx, companyId);
    const yaml = requireString(params.yaml, "yaml");
    try {
      const scenario = parseScenario(yaml, "imported");
      await store.upsertScenario(companyId, scenario.id, yaml);
      return { ok: true, scenarioId: scenario.id };
    } catch (err) {
      if (err instanceof ScenarioParseError) return { ok: false, error: err.message, issues: err.issues };
      throw err;
    }
  });

  ctx.actions.register("queue-run", async (params, context) => {
    const companyId = requireString(params.companyId, "companyId");
    await requireCompanyEnabled(ctx, companyId);
    const agentId = requireString(params.agentId, "agentId");
    const tier = requireString(params.tier, "tier") as EvalTier;
    if (tier !== "headless" && tier !== "heartbeat") throw new Error(`unknown tier ${tier}`);
    const scenarioIds = Array.isArray(params.scenarioIds) ? params.scenarioIds.filter((s): s is string => typeof s === "string") : [];
    if (scenarioIds.length === 0) throw new Error("pick at least one scenario");

    // The heartbeat tier runs on the agent itself, in its own company: eval issues
    // land in the plugin's Evals project and the runs spend the agent's budget.
    if (tier === "heartbeat" && params.confirmSpend !== true) {
      throw new Error("confirm that this run creates eval issues in the Evals project and spends this agent's budget");
    }
    const targetCompanyId = companyId;

    const agent = await ctx.agents.get(agentId, companyId);
    if (!agent) throw new Error("agent not found in this company");
    const repeat = typeof params.repeat === "number" && params.repeat >= 1 && params.repeat <= 20 ? Math.floor(params.repeat) : null;
    const threshold = typeof params.threshold === "number" && params.threshold > 0 && params.threshold <= 1 ? params.threshold : null;
    const id = randomUUID();
    await store.queueRun({
      id,
      company_id: companyId,
      agent_id: agentId,
      tier,
      target_company_id: targetCompanyId,
      scenario_ids: scenarioIds,
      repeat_override: repeat,
      threshold_override: threshold,
      // The host's action context: { actor: { type, userId, agentId, runId }, companyId }.
      requested_by: (context as { actor?: { userId?: string | null } } | undefined)?.actor?.userId ?? null,
    });
    await ctx.activity.log({
      companyId,
      message: `Queued agent eval run (${scenarioIds.length} scenario(s), ${tier} tier)`,
      entityType: "agent",
      entityId: agentId,
      metadata: { runId: id, targetCompanyId },
    });
    return { ok: true, runId: id };
  });

  ctx.jobs.register(JOB_RUN_QUEUED, async () => {
    await drainQueue();
  });

  ctx.jobs.register(JOB_NIGHTLY, async () => {
    for (const last of await store.latestRunPerAgent()) {
      // A heartbeat run creates issues and spends agent budgets; only a person queues one.
      if (last.tier !== "headless") continue;
      await store.queueRun({
        id: randomUUID(),
        company_id: last.company_id,
        agent_id: last.agent_id,
        tier: last.tier,
        target_company_id: last.target_company_id,
        scenario_ids: last.scenario_ids,
        repeat_override: last.repeat_override,
        threshold_override: last.threshold_override == null ? null : Number(last.threshold_override),
        kind: last.kind ?? "instruction",
        requested_by: "nightly",
        trigger: "nightly",
      });
    }
    // Online monitoring (#21): a sample of each agent's issues completed in the last 24 h.
    try {
      await queueNightlySample(ctx, store, { now: new Date(), rng: Math.random });
    } catch (err) {
      ctx.logger.warn("agent-evals: nightly sample not queued", { error: err instanceof Error ? err.message : String(err) });
    }
    await drainQueue();
  });

  /** Nightly sample scores per agent, oldest first (dashboard widget, agent tab). */
  ctx.data.register("sample-scores", async (params) => {
    const companyId = requireString(params.companyId, "companyId");
    const agentId = typeof params.agentId === "string" && params.agentId ? params.agentId : undefined;
    const rows = await store.sampleScores(companyId, agentId);
    const names = new Map((await ctx.agents.list({ companyId })).map((a) => [a.id, a.name]));
    const byAgent = new Map<string, { runId: string; at: string; passed: number; judged: number; score: number | null }[]>();
    for (const r of [...rows].reverse()) {
      const judged = Number(r.judged);
      const passed = Number(r.passed);
      const point = { runId: r.run_id, at: String(r.created_at), passed, judged, score: judged > 0 ? passed / judged : null };
      byAgent.set(r.agent_id, [...(byAgent.get(r.agent_id) ?? []), point]);
    }
    return {
      agents: [...byAgent].map(([id, history]) => ({ agentId: id, name: names.get(id) ?? id, latest: history.at(-1) ?? null, history })),
    };
  });

  return { store, waitForIssueRun };
}

const plugin = definePlugin({
  async setup(ctx) {
    registerAgentEvals(ctx);
  },
  async onHealth() {
    return { status: "ok", message: "Agent Evals ready" };
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
