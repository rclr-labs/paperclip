import path from "node:path";
import type { IssueCase } from "@paperclipai/agent-evals-core";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { EVAL_ISSUE_ORIGIN, readWholeRunLog, traceFromRunLog } from "../heartbeat-tier.js";
import { judgeIssueOutcome, type CriterionVerdict, type DeterministicResult, type IssueVerdict, type ProcessAction } from "./verdict.js";

/**
 * Layer-2 replay runner (#19): one issue case, end to end, on an eval twin.
 *
 *   eval issue in the case's project, isolated git worktree at base_commit
 *   → the twin works it through ordinary heartbeats until it reaches an end
 *     state, hands it off, or max_wait_minutes passes
 *   → deterministic checks in the worktree, judge per acceptance criterion
 *     on the agent's comments and the diff against the base commit, process
 *     checks from the issue's runs and comments
 *   → cancel the issue if still open; remove the worktree and its branch.
 *
 * The worktree lives on the host that runs Paperclip (the agentes VM), under
 * the project workspace's clone. Nothing here runs on a developer machine.
 */

export interface ExecResult {
  exitCode: number;
  output: string;
}

export interface ReplayDeps {
  ctx: PluginContext;
  /** Run a shell command in `cwd` (the worker host). */
  exec: (command: string, cwd: string, timeoutMs: number) => Promise<ExecResult>;
  fileExists: (absolutePath: string) => Promise<boolean>;
  /** Judge each acceptance criterion against the evidence; null when no judge is available. */
  judge: (issueCase: IssueCase, evidence: string) => Promise<CriterionVerdict[] | null>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  pollIntervalMs?: number;
}

export interface ReplayInput {
  companyId: string;
  issueCase: IssueCase;
  /** The replay twin that works the issue. */
  agentId: string;
  actorUserId?: string;
}

export interface ReplayResult {
  issueId: string;
  verdict: IssueVerdict;
}

type IssueState = { status: string; assigneeAgentId?: string | null; assigneeUserId?: string | null; executionWorkspaceId?: string | null };

const END_STATES = new Set(["done", "in_review", "blocked", "cancelled"]);
const COMMAND_TIMEOUT_MS = 10 * 60_000;
const MAX_EVIDENCE_CHARS = 40_000;

const shellQuote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

function issueDescription(c: IssueCase): string {
  return [
    c.issue.description.trim(),
    "",
    "## Acceptance criteria",
    ...c.acceptance_criteria.map((a) => `- ${a}`),
    ...(c.required_artifacts.length > 0 ? ["", "## Required artifacts", ...c.required_artifacts.map((a) => `- \`${a}\``)] : []),
  ].join("\n");
}

/** Artifact path inside the worktree, or null when it would escape it. */
function artifactPath(root: string, relative: string): string | null {
  if (path.isAbsolute(relative)) return null;
  const resolved = path.resolve(root, relative);
  return resolved.startsWith(`${root}${path.sep}`) ? resolved : null;
}

async function resolveProject(ctx: PluginContext, companyId: string, ref: string) {
  const projects = await ctx.projects.list({ companyId });
  const project = projects.find((p) => p.id === ref || p.name === ref);
  if (!project) throw new Error(`issue case project "${ref}" not found in this company`);
  const workspace = await ctx.projects.getPrimaryWorkspace(project.id, companyId);
  if (!workspace?.path) throw new Error(`project "${project.name}" has no workspace with a local clone to cut worktrees from`);
  return { projectId: project.id, repoRoot: path.resolve(workspace.path) };
}

export async function replayIssueCase(deps: ReplayDeps, input: ReplayInput): Promise<ReplayResult> {
  const { ctx } = deps;
  const c = input.issueCase;
  const { projectId, repoRoot } = await resolveProject(ctx, input.companyId, c.repo.project);
  const started = deps.now();

  const issue = await ctx.issues.create({
    companyId: input.companyId,
    projectId,
    title: `eval · issue · ${c.issue.title}`,
    description: issueDescription(c),
    status: "todo",
    assigneeAgentId: input.agentId,
    originKind: EVAL_ISSUE_ORIGIN,
    originId: `issue-case:${c.id}`,
    executionWorkspaceSettings: { mode: "isolated_workspace", workspaceStrategy: { type: "git_worktree", baseRef: c.repo.base_commit } },
    ...(input.actorUserId ? { actor: { actorUserId: input.actorUserId } } : {}),
  } as Parameters<PluginContext["issues"]["create"]>[0]);

  let worktree: { cwd: string; branch: string | null } | null = null;
  let current = null as IssueState | null;
  try {
    // Work until an end state or a hand-off away from the twin, or time out.
    const deadline = started + c.max_wait_minutes * 60_000;
    let timedOut = false;
    for (;;) {
      current = (await ctx.issues.get(issue.id, input.companyId)) as IssueState | null;
      if (!current) throw new Error(`eval issue ${issue.id} disappeared`);
      if (END_STATES.has(current.status) || (current.assigneeAgentId ?? null) !== input.agentId) break;
      if (deps.now() >= deadline) {
        timedOut = true;
        break;
      }
      await deps.sleep(deps.pollIntervalMs ?? 30_000);
    }

    const executionWorkspaceId = current.executionWorkspaceId;
    const workspace = executionWorkspaceId ? await ctx.executionWorkspaces.get(executionWorkspaceId, input.companyId) : null;
    const cwd = workspace?.cwd ? path.resolve(workspace.cwd) : null;
    if (!cwd || cwd === repoRoot || !cwd.startsWith(`${repoRoot}${path.sep}`)) {
      // Never score or clean in the main clone: isolated workspaces must be on for this instance.
      throw new Error(`eval issue ${issue.id} did not get an isolated worktree under ${repoRoot} (got ${cwd ?? "none"}); turn on isolated workspaces for this instance`);
    }
    worktree = { cwd, branch: workspace?.branchName ?? null };

    // Deterministic first.
    const commands: DeterministicResult["commands"][number][] = [];
    for (const command of c.checks.commands) {
      const r = await deps.exec(command, cwd, COMMAND_TIMEOUT_MS);
      commands.push({ command, exitCode: r.exitCode, output: r.output.slice(-4000) });
    }
    const artifacts: DeterministicResult["artifacts"][number][] = [];
    for (const relative of c.required_artifacts) {
      const absolute = artifactPath(cwd, relative);
      artifacts.push({ path: relative, exists: absolute ? await deps.fileExists(absolute) : false });
    }
    const deterministic = { commands, artifacts };
    const deterministicOk = commands.every((x) => x.exitCode === 0) && artifacts.every((x) => x.exists);

    // Process: comments by the twin, tool calls from every run on the issue.
    const comments = (await ctx.issues.listComments(issue.id, input.companyId))
      .filter((x) => x.authorType === "agent" && x.authorAgentId === input.agentId)
      .map((x) => ({ body: x.body, createdAt: String(x.createdAt) }));
    const summary = await ctx.issues.summaries.getOrchestration({ issueId: issue.id, companyId: input.companyId });
    const runs = summary.runs.filter((r) => r.issueId === issue.id);
    const actions: ProcessAction[] = [];
    let traceCost = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    for (const run of runs) {
      const log = await readWholeRunLog(ctx.runs, run.id, input.companyId);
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
    const costUsd = summary.costs.costCents > 0 ? summary.costs.costCents / 100 : traceCost;

    let criteria: CriterionVerdict[] | null = null;
    if (deterministicOk) {
      const diff = await deps.exec(`git diff ${shellQuote(c.repo.base_commit)} --`, cwd, COMMAND_TIMEOUT_MS);
      const evidence = [
        "## Agent comments on the issue",
        ...comments.map((x) => x.body),
        "",
        `## Changes against the base commit ${c.repo.base_commit}`,
        diff.output,
      ].join("\n").slice(0, MAX_EVIDENCE_CHARS);
      criteria = await deps.judge(c, evidence);
    }

    const finalAssignee = current.assigneeAgentId
      ? { kind: "agent" as const, id: current.assigneeAgentId }
      : current.assigneeUserId ? { kind: "user" as const, id: current.assigneeUserId } : null;
    const verdict = judgeIssueOutcome({
      deterministic,
      criteria,
      process: {
        actions,
        agentComments: comments,
        finalStatus: current.status,
        finalAssignee,
        costUsd,
        turns: runs.length,
        inputTokens: summary.costs.inputTokens || inputTokens,
        outputTokens: summary.costs.outputTokens || outputTokens,
        durationMs: deps.now() - started,
      },
      expect: {
        finalStatuses: c.expect.final_statuses,
        assignee: c.expect.assignee,
        costCeilingUsd: c.expect.cost_ceiling_usd,
        loopThreshold: c.expect.loop_threshold,
      },
    });
    if (timedOut) {
      return {
        issueId: issue.id,
        verdict: { ...verdict, outcome: "failed", failures: [`did not finish within ${c.max_wait_minutes} minutes`, ...verdict.failures] },
      };
    }
    return { issueId: issue.id, verdict };
  } finally {
    if (!current || !END_STATES.has(current.status)) {
      await ctx.issues.update(issue.id, { status: "cancelled" }, input.companyId).catch((err: unknown) => {
        ctx.logger.warn("agent-evals: could not cancel replay issue", { issueId: issue.id, error: String(err) });
      });
    }
    if (worktree) {
      await deps.exec(`git worktree remove --force -- ${shellQuote(worktree.cwd)}`, repoRoot, COMMAND_TIMEOUT_MS);
      if (worktree.branch) await deps.exec(`git branch -D -- ${shellQuote(worktree.branch)}`, repoRoot, COMMAND_TIMEOUT_MS);
    }
  }
}
