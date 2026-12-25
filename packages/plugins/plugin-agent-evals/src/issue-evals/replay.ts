import path from "node:path";
import type { IssueCase } from "@paperclipai/agent-evals-core";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { EVAL_ISSUE_ORIGIN } from "../heartbeat-tier.js";
import { collectProcessEvidence } from "./process-evidence.js";
import { judgeIssueOutcome, type CriterionVerdict, type DeterministicResult, type IssueVerdict } from "./verdict.js";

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
/** How long a closed issue's last run may take to wind down before the case is scored anyway. */
const RUN_SETTLE_TIMEOUT_MS = 5 * 60_000;
const ACTIVE_RUN_STATUSES = new Set(["queued", "running"]);
const MAX_EVIDENCE_CHARS = 40_000;

const shellQuote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

/** Where the host puts a dirty worktree it quarantined: paperclip/rescue/<issue>/<time>. */
function rescueRefPrefix(issue: { id: string; identifier?: string | null }): string {
  return `refs/heads/paperclip/rescue/${(issue.identifier ?? issue.id).replace(/[^A-Za-z0-9._-]/g, "-")}/`;
}

function issueDescription(c: IssueCase): string {
  return [
    c.issue.description.trim(),
    "",
    "## Acceptance criteria",
    ...c.acceptance_criteria.map((a) => `- ${a}`),
    ...(c.required_artifacts.length > 0 ? ["", "## Required artifacts", ...c.required_artifacts.map((a) => `- \`${a}\``)] : []),
  ].join("\n");
}

/**
 * An agent closes its issue from inside the run, which goes on for a while:
 * files may still change and the log has no cost yet. Wait for it to end.
 */
async function waitForRunsToEnd(deps: ReplayDeps, issueId: string, companyId: string): Promise<void> {
  const deadline = deps.now() + RUN_SETTLE_TIMEOUT_MS;
  for (;;) {
    const { runs } = await deps.ctx.issues.summaries.getOrchestration({ issueId, companyId });
    if (!runs.some((r) => r.issueId === issueId && ACTIVE_RUN_STATUSES.has(r.status))) return;
    if (deps.now() >= deadline) {
      deps.ctx.logger.warn("agent-evals: scoring a replay whose run has not ended", { issueId });
      return;
    }
    await deps.sleep(Math.min(deps.pollIntervalMs ?? 5_000, 5_000));
  }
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

    if (!timedOut) await waitForRunsToEnd(deps, issue.id, input.companyId);

    // A quarantine moves the agent's work to a rescue branch and puts the worktree back on its recorded
    // branch, so the checks and the judge would look at a tree without that work: do not score it.
    const rescued = await deps.exec(`git for-each-ref --format='%(refname:short)' ${shellQuote(rescueRefPrefix(issue))}`, repoRoot, COMMAND_TIMEOUT_MS);
    const rescueBranches = rescued.exitCode === 0 ? rescued.output.split("\n").map((b) => b.trim()).filter(Boolean) : [];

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
    const evidenceOfWork = await collectProcessEvidence(ctx, issue.id, input.companyId, input.agentId);
    const comments = evidenceOfWork.comments;

    let criteria: CriterionVerdict[] | null = null;
    if (deterministicOk && rescueBranches.length === 0) {
      // New files the agent never committed are untracked, and a plain diff leaves them out.
      const diff = await deps.exec(`git add --all --intent-to-add && git diff ${shellQuote(c.repo.base_commit)} --`, cwd, COMMAND_TIMEOUT_MS);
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
        actions: evidenceOfWork.actions,
        agentComments: comments,
        finalStatus: current.status,
        finalAssignee,
        costUsd: evidenceOfWork.costUsd,
        turns: evidenceOfWork.turns,
        inputTokens: evidenceOfWork.inputTokens,
        outputTokens: evidenceOfWork.outputTokens,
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
    if (rescueBranches.length > 0) {
      return {
        issueId: issue.id,
        verdict: {
          ...verdict,
          outcome: "inconclusive",
          failures: [`the host quarantined the agent's worktree (${rescueBranches.join(", ")}), so its work was not scored`, ...verdict.failures],
        },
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
      // The host may have quarantined a dirty worktree on paperclip/rescue/<issue>/<time>; left behind,
      // a later replay in this repo could read this run's answer with `git log --all`.
      await deps.exec(`git for-each-ref --format='delete %(refname)' ${shellQuote(rescueRefPrefix(issue))} | git update-ref --stdin`, repoRoot, COMMAND_TIMEOUT_MS);
    }
  }
}
