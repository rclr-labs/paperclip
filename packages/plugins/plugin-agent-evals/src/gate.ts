import { randomUUID } from "node:crypto";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import type { ScenarioReport } from "@paperclipai/agent-evals-core";
import type { EvalRunRow } from "./store.js";

/**
 * Regression gate (#14): when an agent's instructions, skills or config change,
 * re-run the scenarios it was admitted on. Plugins cannot block an update (they
 * only see agent.updated after it is applied), so the gate acts afterwards: a
 * regressed scenario pauses the agent. Restoring the previous revision needs a
 * host capability that does not exist yet; until then, pause and notify.
 */

/** Both arms, five times each, as agreed for the gate. */
export const GATE_REPEAT = 5;
/** Pass rate each arm must reach in a gate run (design review 2026-12-12). */
export const GATE_THRESHOLD = 0.8;
/** Spend cap for one gate run (USD); the monthly eval budget still applies. */
export const GATE_MAX_DOLLARS = 25;

export type GateVerdict = "passed" | "regressed" | "inconclusive";

interface GateStore {
  gateScenarios(companyId: string, agentId: string): Promise<string[]>;
  hasActiveGate(companyId: string, agentId: string): Promise<boolean>;
  queueRun(run: Pick<EvalRunRow, "id" | "company_id" | "agent_id" | "tier" | "target_company_id" | "scenario_ids" | "repeat_override" | "requested_by"> & { trigger?: string; threshold_override?: number | null; kind?: string }): Promise<void>;
  setVerdict(runId: string, verdict: GateVerdict, action: string | null): Promise<void>;
}

type GateCtx = Pick<PluginContext, "config" | "agents" | "activity" | "logger">;

function isEvalAgent(agent: { metadata?: unknown } | null): boolean {
  const metadata = agent?.metadata;
  return typeof metadata === "object" && metadata !== null && "paperclipEval" in metadata;
}

/** Queue a gate run for an agent that just changed. Returns the run id, or null when nothing is gated. */
export async function onAgentUpdated(ctx: GateCtx, store: GateStore, event: PluginEvent): Promise<string | null> {
  // The plugin's own changes (pausing, future rollbacks) must never re-trigger the gate.
  if (event.actorType === "plugin") return null;
  const agentId = event.entityId;
  if (!agentId || event.entityType !== "agent") return null;
  const companyId = event.companyId;
  const config = (await ctx.config.get(companyId)) as { enabled?: boolean } | null;
  if (config?.enabled !== true) return null;
  const agent = await ctx.agents.get(agentId, companyId);
  if (!agent || isEvalAgent(agent as { metadata?: unknown })) return null;
  const scenarios = await store.gateScenarios(companyId, agentId);
  if (scenarios.length === 0) return null;
  // Several edits in a row become one gate run; the run reads the agent as it is when it starts.
  if (await store.hasActiveGate(companyId, agentId)) return null;
  const id = randomUUID();
  await store.queueRun({
    id,
    company_id: companyId,
    agent_id: agentId,
    tier: "heartbeat",
    target_company_id: companyId,
    scenario_ids: scenarios,
    repeat_override: GATE_REPEAT,
    threshold_override: GATE_THRESHOLD,
    // Eval agents are hired on behalf of whoever changed the agent (#12).
    requested_by: event.actorType === "user" && event.actorId ? event.actorId : null,
    trigger: "gate",
  });
  await ctx.activity.log({
    companyId,
    message: `Eval gate queued after a change to ${agent.name} (${scenarios.length} scenario(s))`,
    entityType: "agent",
    entityId: agentId,
    metadata: { runId: id, sourceAction: (event.payload as { sourceAction?: string } | undefined)?.sourceAction ?? event.eventType },
  });
  return id;
}

/** Act on a finished gate run. Returns null for runs that are not gate runs. */
export async function concludeGate(
  ctx: GateCtx,
  store: GateStore,
  run: Pick<EvalRunRow, "id" | "company_id" | "agent_id"> & { trigger?: string | null },
  reports: ScenarioReport[],
): Promise<GateVerdict | null> {
  if (run.trigger !== "gate") return null;
  // Scenarios the cap left not run say nothing either way; priority decides which ones those are (#15).
  const judged = reports.filter((r) => r.admission !== "not_run");
  const regressed = judged.filter((r) => r.admission === "regressed").map((r) => r.scenarioId);
  const verdict: GateVerdict = regressed.length > 0 ? "regressed"
    : judged.some((r) => r.admission === "inconclusive") || judged.length === 0 ? "inconclusive" : "passed";
  let action: string | null = null;
  if (verdict === "regressed") {
    await ctx.agents.pause(run.agent_id, run.company_id);
    action = "paused";
    await ctx.activity.log({
      companyId: run.company_id,
      message: `Eval gate: agent regressed on ${regressed.join(", ")} after its last change and was paused. Review the change, then resume it.`,
      entityType: "agent",
      entityId: run.agent_id,
      metadata: { runId: run.id, regressed },
    });
  }
  await store.setVerdict(run.id, verdict, action);
  return verdict;
}
