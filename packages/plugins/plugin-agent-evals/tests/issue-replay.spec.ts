import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseIssueCase } from "@paperclipai/agent-evals-core";
import { replayIssueCase, type ReplayDeps } from "../src/issue-evals/replay.js";
import { hostExec } from "../src/issue-evals/execute-issue-run.js";
import { EVAL_ISSUE_ORIGIN } from "../src/heartbeat-tier.js";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const TWIN = "55555555-5555-4555-8555-555555555555";
const PROJECT = "44444444-4444-4444-8444-444444444444";
const REPO = "/paperclip/repos/ekos-demo";
const WORKTREE = `${REPO}/.paperclip/worktrees/HUB-9-eval`;

const CASE = parseIssueCase(`
id: hub-qa-HUB-123
kind: replay
role: qa
source_issue: HUB-123
repo: { project: ekos-demo, base_commit: 3263d6b9a7 }
issue:
  title: Re-run QA on the new criterion
  description: The PO added a criterion after QA passed.
acceptance_criteria: [QA covers the new criterion]
required_artifacts: [docs/qa/HUB-123.md, ../../etc/passwd]
checks: { commands: ["pnpm test --run"] }
expect: { cost_ceiling_usd: 2 }
max_wait_minutes: 5
`);

const line = (o: unknown) => `${JSON.stringify({ ts: "t", stream: "stdout", chunk: `${JSON.stringify(o)}\n` })}\n`;
const RUN_LOG =
  line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file: "a" } }] } })
  + line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Edit", input: { file: "a" } }] } })
  + line({ type: "result", subtype: "success", is_error: false, result: "done", total_cost_usd: 0.4, num_turns: 7, usage: { input_tokens: 100, output_tokens: 20 } });

function fakes(opts: { finalStatus?: string | null; workspaceCwd?: string; existing?: string[]; testExit?: number; rescueBranches?: string } = {}) {
  const created: Array<Record<string, unknown>> = [];
  const updates: Array<Record<string, unknown>> = [];
  const commands: Array<{ command: string; cwd: string }> = [];
  const checkedPaths: string[] = [];
  const judged: string[] = [];
  let polls = 0;
  const finalStatus = opts.finalStatus === undefined ? "done" : opts.finalStatus;
  const ctx = {
    projects: {
      list: async () => [{ id: PROJECT, name: "ekos-demo" }],
      getPrimaryWorkspace: async () => ({ id: "ws1", path: REPO, repoUrl: null, repoRef: "main", defaultRef: "main" }),
    },
    issues: {
      create: async (input: Record<string, unknown>) => {
        created.push(input);
        return { id: "i1", identifier: "HUB-9" };
      },
      get: async () => {
        polls++;
        const done = finalStatus !== null && polls >= 2;
        return { id: "i1", status: done ? finalStatus : "in_progress", assigneeAgentId: TWIN, assigneeUserId: null, executionWorkspaceId: "ew1" };
      },
      update: async (_id: string, patch: Record<string, unknown>) => {
        updates.push(patch);
        return {};
      },
      listComments: async () => [
        { authorType: "agent", authorAgentId: TWIN, body: "QA done; report in docs/qa/HUB-123.md.", createdAt: "2026-12-16T10:00:00Z" },
        { authorType: "user", authorAgentId: null, body: "thanks", createdAt: "2026-12-16T10:01:00Z" },
      ],
      summaries: {
        getOrchestration: async () => ({ runs: [{ id: "run1", issueId: "i1", agentId: TWIN, status: "succeeded" }], costs: { costCents: 40, inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 } }),
      },
    },
    executionWorkspaces: { get: async () => ({ id: "ew1", cwd: opts.workspaceCwd ?? WORKTREE, path: opts.workspaceCwd ?? WORKTREE, branchName: "HUB-9-eval", baseRef: "3263d6b9a7" }) },
    runs: { readLog: async () => ({ content: RUN_LOG }) },
    logger: { warn: () => undefined, info: () => undefined, error: () => undefined },
  };
  const deps: ReplayDeps = {
    ctx: ctx as never,
    exec: async (command, cwd) => {
      commands.push({ command, cwd });
      if (command.startsWith("pnpm test")) return { exitCode: opts.testExit ?? 0, output: "ok" };
      if (command.startsWith("git for-each-ref --format='%(refname:short)'")) return { exitCode: 0, output: opts.rescueBranches ?? "" };
      if (command.includes("git diff")) return { exitCode: 0, output: "+ new criterion covered" };
      return { exitCode: 0, output: "" };
    },
    fileExists: async (p) => {
      checkedPaths.push(p);
      return (opts.existing ?? [`${WORKTREE}/docs/qa/HUB-123.md`]).includes(p);
    },
    judge: async (_c, evidence) => {
      judged.push(evidence);
      return [{ criterion: "QA covers the new criterion", passed: true, reason: "covered" }];
    },
    sleep: async () => undefined,
    now: (() => { let t = 0; return () => (t += 30_000); })(),
  };
  return { deps, created, updates, commands, checkedPaths, judged };
}

describe("worktree replay runner (#19)", () => {
  it("creates a hidden eval issue in a fresh git worktree at the base commit, assigned to the replay twin", async () => {
    const f = fakes();
    await replayIssueCase(f.deps, { companyId: COMPANY, issueCase: CASE, agentId: TWIN });
    expect(f.created).toEqual([expect.objectContaining({
      companyId: COMPANY,
      projectId: PROJECT,
      assigneeAgentId: TWIN,
      originKind: EVAL_ISSUE_ORIGIN,
      originId: "issue-case:hub-qa-HUB-123",
      executionWorkspaceSettings: { mode: "isolated_workspace", workspaceStrategy: { type: "git_worktree", baseRef: "3263d6b9a7" } },
    })]);
    expect(String(f.created[0]!.description)).toContain("QA covers the new criterion");
  });

  it("scores the issue end to end: commands and artifacts in the worktree, judge on the evidence, process from runs and comments", async () => {
    const f = fakes();
    const result = await replayIssueCase(f.deps, { companyId: COMPANY, issueCase: CASE, agentId: TWIN });
    expect(result.verdict.outcome).toBe("failed"); // ../../etc/passwd is refused as an artifact path
    expect(result.verdict.failures).toEqual([expect.stringContaining("../../etc/passwd")]);
    expect(f.commands).toContainEqual({ command: "pnpm test --run", cwd: WORKTREE });
    expect(f.checkedPaths).toEqual([`${WORKTREE}/docs/qa/HUB-123.md`]);
    expect(result.verdict.recorded).toMatchObject({ costUsd: 0.4, inputTokens: 100, outputTokens: 20 });
    expect(result.verdict.process).toEqual({ loop: true, handoff: true, finalState: true, budget: true });
  });

  it("passes a clean run, and gives the judge the agent's comments and the diff against the base commit", async () => {
    const f = fakes();
    const clean = { ...CASE, required_artifacts: ["docs/qa/HUB-123.md"] };
    const result = await replayIssueCase(f.deps, { companyId: COMPANY, issueCase: clean, agentId: TWIN });
    expect(result.verdict.outcome).toBe("passed");
    expect(f.judged[0]).toContain("QA done; report in docs/qa/HUB-123.md.");
    expect(f.judged[0]).toContain("+ new criterion covered");
    expect(f.judged[0]).not.toContain("thanks");
    expect(f.commands.find((x) => x.command.includes("git diff"))?.command).toBe("git add --all --intent-to-add && git diff '3263d6b9a7' --");
  });

  it("shows the judge a new file the agent never committed", async () => {
    const repo = mkdtempSync(path.join(tmpdir(), "replay-diff-"));
    try {
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd: repo, encoding: "utf8" }).trim();
      git("init", "-q");
      writeFileSync(path.join(repo, "a.txt"), "base\n");
      git("add", ".");
      git("commit", "-qm", "base");
      const base = git("rev-parse", "HEAD");
      writeFileSync(path.join(repo, "adr.md"), "Decision: cache for one minute\n");
      const f = fakes();
      const fake = f.deps.exec;
      const deps: ReplayDeps = { ...f.deps, exec: (command, cwd, ms) => (cwd === WORKTREE && command.startsWith("git") ? hostExec(command, repo, ms) : fake(command, cwd, ms)) };
      await replayIssueCase(deps, { companyId: COMPANY, issueCase: { ...CASE, required_artifacts: [], repo: { ...CASE.repo, base_commit: base } }, agentId: TWIN });
      expect(f.judged[0]).toContain("+Decision: cache for one minute");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("scores only after the agent's run has ended: agents close the issue while still running", async () => {
    const f = fakes();
    const issues = (f.deps.ctx as unknown as { issues: { summaries: { getOrchestration: () => Promise<{ runs: { status: string }[] }> } } }).issues;
    const ended = issues.summaries.getOrchestration;
    let reads = 0;
    issues.summaries.getOrchestration = async () => {
      const summary = await ended();
      if (++reads <= 2) {
        expect(f.commands).toEqual([]);
        return { ...summary, runs: summary.runs.map((r) => ({ ...r, status: "running" })) };
      }
      return summary;
    };
    await replayIssueCase(f.deps, { companyId: COMPANY, issueCase: CASE, agentId: TWIN });
    expect(reads).toBeGreaterThan(2);
    expect(f.commands).toContainEqual({ command: "pnpm test --run", cwd: WORKTREE });
  });

  it("does not wait forever for a run that never ends", async () => {
    const f = fakes();
    const issues = (f.deps.ctx as unknown as { issues: { summaries: { getOrchestration: () => Promise<{ runs: { status: string }[] }> } } }).issues;
    const ended = issues.summaries.getOrchestration;
    issues.summaries.getOrchestration = async () => { const s = await ended(); return { ...s, runs: s.runs.map((r) => ({ ...r, status: "running" })) }; };
    const result = await replayIssueCase(f.deps, { companyId: COMPANY, issueCase: { ...CASE, required_artifacts: [] }, agentId: TWIN });
    expect(result.verdict.outcome).toBe("passed");
  });

  it("skips the judge when a deterministic check fails", async () => {
    const f = fakes({ testExit: 1 });
    const result = await replayIssueCase(f.deps, { companyId: COMPANY, issueCase: { ...CASE, required_artifacts: [] }, agentId: TWIN });
    expect(result.verdict.outcome).toBe("failed");
    expect(f.judged).toEqual([]);
  });

  it("is inconclusive when the host quarantined the agent's work: the worktree no longer holds what the agent made", async () => {
    for (const testExit of [0, 1]) {
      const f = fakes({ testExit, rescueBranches: "paperclip/rescue/HUB-9/20261222T010203Z" });
      const result = await replayIssueCase(f.deps, { companyId: COMPANY, issueCase: { ...CASE, required_artifacts: [] }, agentId: TWIN });
      expect(result.verdict.outcome).toBe("inconclusive");
      expect(result.verdict.failures[0]).toContain("paperclip/rescue/HUB-9/20261222T010203Z");
      expect(f.judged).toEqual([]);
      expect(f.commands.at(-1)?.command).toContain("git update-ref --stdin");
    }
  });

  it("removes the worktree, its branch and any rescue branch the host made for the issue from the main clone afterwards", async () => {
    // The host quarantines a dirty worktree on paperclip/rescue/<issue>/<time>; left behind, a later
    // replay in the same repo could read this run's answer with `git log --all`.
    const f = fakes();
    await replayIssueCase(f.deps, { companyId: COMPANY, issueCase: CASE, agentId: TWIN });
    expect(f.commands.slice(-3)).toEqual([
      { command: `git worktree remove --force -- '${WORKTREE}'`, cwd: REPO },
      { command: "git branch -D -- 'HUB-9-eval'", cwd: REPO },
      { command: "git for-each-ref --format='delete %(refname)' 'refs/heads/paperclip/rescue/HUB-9/' | git update-ref --stdin", cwd: REPO },
    ]);
  });

  it("never runs anything in, or removes, the main clone when the host did not isolate the issue", async () => {
    const f = fakes({ workspaceCwd: REPO });
    await expect(replayIssueCase(f.deps, { companyId: COMPANY, issueCase: CASE, agentId: TWIN })).rejects.toThrow(/isolated/);
    expect(f.commands).toEqual([]);
  });

  it("stops at max_wait_minutes, fails the case, cancels the issue and still cleans up", async () => {
    const f = fakes({ finalStatus: null });
    const result = await replayIssueCase(f.deps, { companyId: COMPANY, issueCase: CASE, agentId: TWIN });
    expect(result.verdict.outcome).toBe("failed");
    expect(result.verdict.failures).toContainEqual(expect.stringMatching(/did not finish within 5 minutes/));
    expect(f.updates).toContainEqual({ status: "cancelled" });
    expect(f.commands.at(-3)?.command).toMatch(/^git worktree remove/);
  });
});
