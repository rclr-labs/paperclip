import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { createEvalAgents, type EvalAgentRegistry } from "../eval-agents.js";
import { DEFAULT_EVAL_BUDGET_MONTHLY_USD, type PluginEvalConfig } from "../execute-run.js";
import type { WaitForIssueRun } from "../heartbeat-tier.js";
import type { EvalRunRow } from "../store.js";
import { buildCriteriaJudge } from "./execute-issue-run.js";
import { collectProcessEvidence, type ProcessEvidence } from "./process-evidence.js";
import { judgeIssueOutcome, type CriterionVerdict } from "./verdict.js";

/**
 * Online monitoring (#21): every night, a sample of the real issues agents
 * completed in the last 24 hours is scored with layer 2's acceptance-criteria
 * judge and process checks. No golden answer and no re-execution: the judge
 * reads what the agent reported on the issue, the process checks read its runs.
 */

export const SAMPLE_RATE = 0.1;
export const SAMPLE_NIGHTLY_CAP_USD = 10;
export const DEFAULT_ISSUE_COST_CEILING_USD = 10;
const WINDOW_MS = 24 * 3_600_000;
const MAX_EVIDENCE_CHARS = 40_000;
const PLUGIN_ORIGIN_PREFIX = "plugin:paperclipai.plugin-agent-evals";
const FALLBACK_CRITERION = "The delivered work does what the issue asked for";

/** 10% of an agent's completed issues, at least one when it completed any. */
export function sampleSize(count: number, rate = SAMPLE_RATE): number {
  return count === 0 ? 0 : Math.max(1, Math.round(count * rate));
}

/** Per agent (in order of first appearance), a random sample without repeats. */
export function pickSample<T extends { id: string; assigneeAgentId: string | null }>(issues: readonly T[], rng: () => number, rate = SAMPLE_RATE): Map<string, T[]> {
  const byAgent = new Map<string, T[]>();
  for (const issue of issues) {
    if (!issue.assigneeAgentId) continue;
    const list = byAgent.get(issue.assigneeAgentId) ?? [];
    list.push(issue);
    byAgent.set(issue.assigneeAgentId, list);
  }
  const picked = new Map<string, T[]>();
  for (const [agentId, list] of byAgent) {
    const pool = [...list];
    const n = sampleSize(pool.length, rate);
    // Partial Fisher-Yates: the first n slots end up a uniform sample.
    for (let i = 0; i < n; i++) {
      const j = i + Math.floor(rng() * (pool.length - i));
      [pool[i], pool[j]] = [pool[j]!, pool[i]!];
    }
    picked.set(agentId, pool.slice(0, n));
  }
  return picked;
}

const CHECKLIST = /^\s*[-*]\s+\[[ xX]\]\s+(.+?)\s*$/;
const LIST_ITEM = /^\s*(?:[-*]|\d+[.)])\s+(.+?)\s*$/;
const CRITERIA_HEADING = /^\s*(?:#+\s*|\*\*)?\s*(?:acceptance criteria|acceptance|done when|definition of done|crit[ée]rios de aceite|crit[ée]rios)\b/i;
const ANY_HEADING = /^\s*(?:#+\s+\S|\*\*[^*]+\*\*:?\s*$)/;

/**
 * The acceptance criteria a real issue states: its checklist items, else the
 * list under an acceptance / done-when heading, else the request itself.
 */
export function criteriaFromDescription(description: string): string[] {
  const lines = description.split("\n");
  const checklist = lines.flatMap((l) => CHECKLIST.exec(l)?.[1] ?? []);
  if (checklist.length > 0) return checklist;
  const start = lines.findIndex((l) => CRITERIA_HEADING.test(l));
  if (start >= 0) {
    const items: string[] = [];
    for (const line of lines.slice(start + 1)) {
      if (ANY_HEADING.test(line)) break;
      const m = LIST_ITEM.exec(line);
      if (m) items.push(m[1]!);
    }
    if (items.length > 0) return items;
  }
  return [FALLBACK_CRITERION];
}

type SampledIssue = { id: string; assigneeAgentId: string | null; completedAt?: string | Date | null; originKind?: string | null };

/** Queue one sample run (kind issue, trigger sample) per agent; returns how many. */
export async function queueNightlySample(
  ctx: PluginContext,
  store: { queueRun(run: Parameters<import("../store.js").EvalStore["queueRun"]>[0]): Promise<void> },
  opts: { now: Date; rng: () => number },
): Promise<number> {
  const until = opts.now.getTime();
  let queued = 0;
  for (const company of await ctx.companies.list()) {
    const config = (await ctx.config.get(company.id)) as PluginEvalConfig;
    if (config.enabled !== true) continue;
    const agents = await ctx.agents.list({ companyId: company.id });
    const evalAgentIds = new Set(agents.filter((a) => ((a as { metadata?: Record<string, unknown> | null }).metadata ?? {})["paperclipEval"]).map((a) => a.id));
    const issues = ((await ctx.issues.list({ companyId: company.id, status: "done", limit: 1000 })) as unknown as SampledIssue[]).filter((i) => {
      if (!i.assigneeAgentId || evalAgentIds.has(i.assigneeAgentId)) return false;
      if (String(i.originKind ?? "").startsWith(PLUGIN_ORIGIN_PREFIX)) return false;
      const completed = i.completedAt ? new Date(i.completedAt).getTime() : Number.NaN;
      return completed > until - WINDOW_MS && completed <= until;
    });
    for (const [agentId, sample] of pickSample(issues, opts.rng)) {
      await store.queueRun({
        id: randomUUID(), company_id: company.id, agent_id: agentId, tier: "heartbeat", target_company_id: company.id,
        scenario_ids: sample.map((i) => i.id), repeat_override: null, requested_by: "nightly", trigger: "sample", kind: "issue",
      });
      queued++;
    }
  }
  return queued;
}

export interface SampleRunStore {
  spentThisMonth(companyId: string): Promise<number>;
  /** Eval spend of sample runs created since `since` (tonight's cap). */
  sampleSpentSince(companyId: string, since: Date): Promise<number>;
  saveIssueResult(runId: string, caseId: string, outcome: string, report: unknown): Promise<void>;
  finishRun(id: string, status: "completed" | "failed", spentUsd: number, error: string | null): Promise<void>;
  evalAgents: EvalAgentRegistry;
}

type CaseLike = { id: string; issue: { title: string; description: string }; acceptance_criteria: string[] };
export type SampleJudge = (c: CaseLike, evidence: string, onCost: (usd: number) => void) => Promise<CriterionVerdict[] | null>;

export interface SampleRunOptions {
  judge?: SampleJudge;
  evidence?: (ctx: PluginContext, issueId: string, companyId: string, agentId: string) => Promise<ProcessEvidence>;
  waitForIssueRun?: WaitForIssueRun;
  now?: () => number;
}

type IssueRecord = {
  id: string; title: string; description?: string | null; status: string; identifier?: string | null;
  assigneeAgentId?: string | null; assigneeUserId?: string | null; startedAt?: string | Date | null; completedAt?: string | Date | null;
};

/** Score one sample run's issues. Never throws; failures are recorded on the run. */
export async function executeSampleRun(ctx: PluginContext, store: SampleRunStore, run: EvalRunRow, opts: SampleRunOptions = {}): Promise<void> {
  const now = opts.now ?? Date.now;
  const config = (await ctx.config.get(run.company_id)) as PluginEvalConfig & { issueCostCeilingUsd?: number };
  let spent = 0;
  let evalAgents: ReturnType<typeof createEvalAgents> | undefined;
  try {
    if (config.enabled !== true) throw new Error("Agent Evals is not enabled in this company");
    const monthlyLeft = (config.evalBudgetMonthlyUsd ?? DEFAULT_EVAL_BUDGET_MONTHLY_USD) - await store.spentThisMonth(run.company_id);
    const tonight = new Date(now());
    tonight.setUTCHours(0, 0, 0, 0);
    const cap = Math.min(SAMPLE_NIGHTLY_CAP_USD - await store.sampleSpentSince(run.company_id, tonight), monthlyLeft);

    let judge = opts.judge;
    const judgeFor = async (): Promise<SampleJudge> => {
      if (judge) return judge;
      evalAgents = createEvalAgents({ ctx, registry: store.evalAgents, companyId: run.company_id });
      let charge: (usd: number) => void = () => undefined;
      const criteriaJudge = await buildCriteriaJudge(ctx, run, evalAgents, opts.waitForIssueRun, undefined, (usd) => charge(usd));
      judge = (c, evidence, onCost) => {
        charge = onCost;
        return criteriaJudge(c as never, evidence);
      };
      return judge;
    };
    const collect = opts.evidence ?? collectProcessEvidence;

    for (const issueId of run.scenario_ids) {
      if (spent >= cap) {
        await store.saveIssueResult(run.id, issueId, "not_run", { outcome: "not_run", issueId, reason: `tonight's $${SAMPLE_NIGHTLY_CAP_USD} sampling cap (or the monthly eval budget) is spent` });
        continue;
      }
      try {
        const issue = (await ctx.issues.get(issueId, run.company_id)) as IssueRecord | null;
        if (!issue) throw new Error(`issue ${issueId} not found`);
        const work = await collect(ctx, issueId, run.company_id, run.agent_id);
        const description = issue.description?.trim() || issue.title;
        const c: CaseLike = { id: issueId, issue: { title: issue.title, description }, acceptance_criteria: criteriaFromDescription(description) };
        const evidence = [`## Final status: ${issue.status}`, "## Agent comments on the issue", ...work.comments.map((x) => x.body)].join("\n").slice(0, MAX_EVIDENCE_CHARS);
        const criteria = await (await judgeFor())(c, evidence, (usd) => { spent += usd; });
        const started = issue.startedAt ? new Date(issue.startedAt).getTime() : Number.NaN;
        const completed = issue.completedAt ? new Date(issue.completedAt).getTime() : Number.NaN;
        const verdict = judgeIssueOutcome({
          deterministic: { commands: [], artifacts: [] },
          criteria,
          process: {
            actions: work.actions,
            agentComments: work.comments,
            finalStatus: issue.status,
            finalAssignee: issue.assigneeAgentId ? { kind: "agent", id: issue.assigneeAgentId } : issue.assigneeUserId ? { kind: "user", id: issue.assigneeUserId } : null,
            costUsd: work.costUsd,
            turns: work.turns,
            inputTokens: work.inputTokens,
            outputTokens: work.outputTokens,
            durationMs: Number.isFinite(completed - started) ? completed - started : 0,
          },
          expect: { finalStatuses: ["done"], assignee: "any", costCeilingUsd: config.issueCostCeilingUsd ?? DEFAULT_ISSUE_COST_CEILING_USD },
        });
        await store.saveIssueResult(run.id, issueId, verdict.outcome, { ...verdict, issueId, identifier: issue.identifier ?? null, title: issue.title });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.logger.warn("agent-evals: sampled issue not scored", { runId: run.id, issueId, error: message });
        await store.saveIssueResult(run.id, issueId, "error", { outcome: "error", issueId, error: message });
      }
    }
    await store.finishRun(run.id, "completed", spent, null);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ctx.logger.error("agent-evals: sample run failed", { runId: run.id, error: message });
    await store.finishRun(run.id, "failed", spent, message);
  } finally {
    await evalAgents?.pauseResumed();
  }
}
