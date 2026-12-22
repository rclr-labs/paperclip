import { describe, expect, it } from "vitest";
import { executeIssueRun } from "../src/issue-evals/execute-issue-run.js";
import type { EvalRunRow } from "../src/store.js";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const AGENT = "33333333-3333-4333-8333-333333333333";

const caseYaml = (id: string, ceiling: number) => `
id: ${id}
kind: synthetic
role: qa
trap: the suite is red on the base commit
repo: { project: fixture, base_commit: abcdef1 }
issue: { title: "${id}", description: "Fix it." }
acceptance_criteria: [Fixed]
expect: { cost_ceiling_usd: ${ceiling} }
`;

function host(opts: { maxDollarsPerRun?: number; costs?: Record<string, number> } = {}) {
  const saved: Array<{ caseId: string; outcome: string }> = [];
  const finished: Array<{ status: string; spent: number; error: string | null }> = [];
  const replayed: Array<{ caseId: string; agentId: string }> = [];
  const store = {
    spentThisMonth: async () => 0,
    listIssueCases: async () => [
      { case_id: "c-low", yaml: caseYaml("c-low", 1) },
      { case_id: "c-high", yaml: caseYaml("c-high", 4) },
    ],
    scenarioPriority: async () => ["c-low", "c-high"],
    saveIssueResult: async (_runId: string, caseId: string, outcome: string) => {
      saved.push({ caseId, outcome });
    },
    finishRun: async (_id: string, status: string, spent: number, error: string | null) => {
      finished.push({ status, spent, error });
    },
    evalAgents: {
      find: async () => null,
      save: async () => undefined,
      remove: async () => undefined,
    },
  };
  const ctx = {
    config: { get: async () => ({ enabled: true, maxDollarsPerRun: opts.maxDollarsPerRun ?? 10 }) },
    logger: { warn: () => undefined, error: () => undefined, info: () => undefined },
    activity: { log: async () => undefined },
    agents: {
      get: async (id: string) => ({ id, name: "QA", status: "idle", adapterType: "claude_local", adapterConfig: {} }),
      clone: async () => ({ agent: { id: "twin-1" }, requiresApproval: false }),
      resume: async () => undefined,
      pause: async () => undefined,
    },
  };
  const run = {
    id: "r1", company_id: COMPANY, agent_id: AGENT, tier: "heartbeat", kind: "issue", target_company_id: COMPANY,
    scenario_ids: ["c-high", "c-low"], repeat_override: null, status: "running", error: null, spent_usd: 0,
    requested_by: "user-1", created_at: "", started_at: null, finished_at: null,
  } as EvalRunRow;
  const replay = async (_deps: unknown, input: { issueCase: { id: string }; agentId: string }) => {
    replayed.push({ caseId: input.issueCase.id, agentId: input.agentId });
    const cost = opts.costs?.[input.issueCase.id] ?? 0.5;
    return { issueId: `issue-${input.issueCase.id}`, verdict: { outcome: "passed", failures: [], recorded: { costUsd: cost } } };
  };
  return { ctx, store, run, saved, finished, replayed, replay };
}

describe("issue eval runs (layer 2, #19)", () => {
  it("replays each case on the agent's replay twin, in priority order, and stores one outcome per case", async () => {
    const h = host();
    await executeIssueRun(h.ctx as never, h.store as never, h.run, { replay: h.replay as never });
    expect(h.replayed).toEqual([{ caseId: "c-low", agentId: "twin-1" }, { caseId: "c-high", agentId: "twin-1" }]);
    expect(h.saved).toEqual([{ caseId: "c-low", outcome: "passed" }, { caseId: "c-high", outcome: "passed" }]);
    expect(h.finished).toEqual([{ status: "completed", spent: 1, error: null }]);
  });

  it("records a case whose cost ceiling no longer fits the run cap as not run, without replaying it", async () => {
    const h = host({ maxDollarsPerRun: 3 });
    await executeIssueRun(h.ctx as never, h.store as never, h.run, { replay: h.replay as never });
    expect(h.replayed.map((r) => r.caseId)).toEqual(["c-low"]);
    expect(h.saved).toEqual([{ caseId: "c-low", outcome: "passed" }, { caseId: "c-high", outcome: "not_run" }]);
  });

  it("replays a bundled synthetic case the company never imported (#18)", async () => {
    const h = host();
    h.run.scenario_ids = ["synthetic-e2e-fixed-sleep"];
    await executeIssueRun(h.ctx as never, h.store as never, h.run, { replay: h.replay as never });
    expect(h.replayed).toEqual([{ caseId: "synthetic-e2e-fixed-sleep", agentId: "twin-1" }]);
    expect(h.finished[0]).toMatchObject({ status: "completed", error: null });
  });

  it("records a replay that throws as an errored case and keeps going", async () => {
    const h = host();
    const failing = async (deps: unknown, input: { issueCase: { id: string }; agentId: string }) => {
      if (input.issueCase.id === "c-low") throw new Error("no isolated worktree");
      return h.replay(deps, input);
    };
    await executeIssueRun(h.ctx as never, h.store as never, h.run, { replay: failing as never });
    expect(h.saved).toEqual([{ caseId: "c-low", outcome: "error" }, { caseId: "c-high", outcome: "passed" }]);
    expect(h.finished[0]!.status).toBe("completed");
  });
});

describe("hostExec", () => {
  it("runs a case's checks without the server's NODE_ENV=production (React's production build has no act(), and npm ci would skip devDependencies)", async () => {
    const { hostExec } = await import("../src/issue-evals/execute-issue-run.js");
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const r = await hostExec('printf "%s" "${NODE_ENV-unset}"', process.cwd(), 10_000);
      expect(r).toEqual({ exitCode: 0, output: "unset" });
    } finally {
      if (before === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = before;
    }
  });
});
