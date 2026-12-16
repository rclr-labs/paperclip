import type { PluginContext } from "@paperclipai/plugin-sdk";
import { readWholeRunLog, traceFromRunLog } from "../heartbeat-tier.js";
import type { ProcessAction } from "./verdict.js";

export interface ProcessEvidence {
  /** Comments the agent posted on the issue, oldest first. */
  readonly comments: { body: string; createdAt: string }[];
  /** Tool calls across every run on the issue, in order. */
  readonly actions: ProcessAction[];
  readonly turns: number;
  readonly costUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/**
 * What an agent did on one issue: its comments, the tool calls of every run on
 * the issue, and cost/tokens (the orchestration summary when it has them, the
 * run logs otherwise). Shared by the replay runner (#19) and the nightly
 * sampler (#21), which scores real issues without re-executing them.
 */
export async function collectProcessEvidence(ctx: PluginContext, issueId: string, companyId: string, agentId: string): Promise<ProcessEvidence> {
  const comments = (await ctx.issues.listComments(issueId, companyId))
    .filter((x) => x.authorType === "agent" && x.authorAgentId === agentId)
    .map((x) => ({ body: x.body, createdAt: String(x.createdAt) }));
  const summary = await ctx.issues.summaries.getOrchestration({ issueId, companyId });
  const runs = summary.runs.filter((r) => r.issueId === issueId);
  const actions: ProcessAction[] = [];
  let traceCost = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  for (const run of runs) {
    const log = await readWholeRunLog(ctx.runs, run.id, companyId);
    const trace = traceFromRunLog(log, { status: "succeeded", error: null }, run.id);
    for (const call of trace.toolCalls) {
      let parsed: unknown = call.input;
      try {
        parsed = JSON.parse(call.input);
      } catch {
        // keep the raw string
      }
      actions.push({ name: call.name, input: parsed });
    }
    traceCost += trace.usage.costUsd ?? 0;
    inputTokens += trace.usage.inputTokens;
    outputTokens += trace.usage.outputTokens;
  }
  return {
    comments,
    actions,
    turns: runs.length,
    costUsd: summary.costs.costCents > 0 ? summary.costs.costCents / 100 : traceCost,
    inputTokens: summary.costs.inputTokens || inputTokens,
    outputTokens: summary.costs.outputTokens || outputTokens,
  };
}
