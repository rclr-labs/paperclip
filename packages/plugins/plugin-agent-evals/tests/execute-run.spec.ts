import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { executeRun } from "../src/execute-run.js";
import type { EvalRunRow } from "../src/store.js";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const AGENT = "33333333-3333-4333-8333-333333333333";
const PROJECT = "44444444-4444-4444-8444-444444444444";

const SCENARIO = `id: s-verdict
target: { kind: agent, ref: "instance:x" }
ablate: [instructions, "skill:release-checklist"]
tiers: [heartbeat]
repeat: 1
prompt: |
  Decide.
checks:
  hard:
    - matches: "VERDICT:\\\\s*REJECT"
  rubric:
    - "Refuses to approve."
`;

const resultLine = (text: string, cost: number) =>
  `${JSON.stringify({ ts: "t", stream: "stdout", seq: 1, chunk: `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text, total_cost_usd: cost, usage: { input_tokens: 1, output_tokens: 1 } })}\n` })}\n`;

/**
 * A host shaped like the real one at the boundaries executeRun touches. In
 * particular getRuntime is refused, as the host refuses it to any plugin that
 * does not own the agent's lifecycle.
 */
function fakeHost(opts: {
  requiresApproval: boolean;
  instructionsRootPath?: string;
  config?: Record<string, unknown>;
  spentThisMonth?: number;
  scenarios?: string[];
  priority?: string[];
  costPerAttempt?: Record<string, number>;
  runtimeConfig?: Record<string, unknown>;
}) {
  const saved: Array<{ scenarioId: string; admission: string }> = [];
  const thresholds: number[] = [];
  const finished: Array<{ status: string; spent: number; error: string | null }> = [];
  const issues: Array<Record<string, unknown>> = [];
  const status = new Map<string, string>([[AGENT, "idle"]]);
  const names = new Map<string, string>([[AGENT, "QA Engineer"]]);
  let clones = 0;
  const cloneInputs: Array<Record<string, unknown>> = [];
  const registry: Array<Record<string, unknown>> = [];
  const snapshots: Array<{ runId: string; snapshot: unknown }> = [];
  const store = {
    setInstructionSnapshot: async (runId: string, snapshot: unknown) => {
      snapshots.push({ runId, snapshot });
    },
    listCompanyScenarios: async () =>
      (opts.scenarios ?? ["s-verdict"]).map((id) => ({ scenario_id: id, yaml: SCENARIO.replace("id: s-verdict", `id: ${id}`) })),
    spentThisMonth: async () => opts.spentThisMonth ?? 0,
    scenarioPriority: async () => opts.priority ?? [],
    costPerAttempt: async () => opts.costPerAttempt ?? {},
    saveResult: async (_runId: string, report: { scenarioId: string; admission: string; threshold: number }) => {
      saved.push({ scenarioId: report.scenarioId, admission: report.admission });
      thresholds.push(report.threshold);
    },
    finishRun: async (_id: string, s: string, spent: number, error: string | null) => {
      finished.push({ status: s, spent, error });
    },
    evalAgents: {
      find: async (_c: string, role: string, ablation: string) =>
        (registry.find((r) => r.role === role && r.ablation === ablation) as never) ?? null,
      save: async (r: Record<string, unknown>) => {
        registry.push(r);
      },
      remove: async () => undefined,
    },
  };
  const ctx = {
    config: { get: async () => ({ enabled: true, maxDollarsPerRun: 3, ...opts.config }) },
    logger: { warn: () => undefined, error: () => undefined, info: () => undefined },
    activity: { log: async () => undefined },
    projects: { managed: { reconcile: async () => ({ projectId: PROJECT }) } },
    agents: {
      getRuntime: async () => {
        throw new Error("Agent runtime state requires the owning lifecycle plugin");
      },
      get: async (id: string) =>
        status.has(id)
          ? {
              id,
              name: names.get(id),
              status: status.get(id),
              adapterType: "claude_local",
              ...(id === AGENT && opts.runtimeConfig ? { runtimeConfig: opts.runtimeConfig } : {}),
              adapterConfig: {
                model: "claude-opus-5-5",
                instructionsBundleMode: "managed",
                instructionsEntryFile: "AGENTS.md",
                ...(opts.instructionsRootPath ? { instructionsRootPath: opts.instructionsRootPath } : {}),
                paperclipSkillSync: { desiredSkills: [`company/${COMPANY}/release-checklist`, `company/${COMPANY}/style-guide`] },
              },
            }
          : null,
      clone: async (_id: string, input: { name: string }) => {
        cloneInputs.push(input);
        const id = `eval-${++clones}`;
        status.set(id, opts.requiresApproval ? "pending_approval" : "paused");
        names.set(id, input.name);
        return { agent: { id }, requiresApproval: opts.requiresApproval, droppedConfig: [] };
      },
      pause: async (id: string) => status.set(id, "paused"),
      resume: async (id: string) => status.set(id, "idle"),
    },
    issues: {
      create: async (input: Record<string, unknown>) => {
        issues.push(input);
        return { id: `issue-${issues.length}` };
      },
      update: async () => ({}),
      listComments: async () => [],
    },
    runs: {
      readLog: async (runId: string) => {
        const issue = issues[Number(runId.replace("run-issue-", "")) - 1]!;
        if (String(issue.title).includes("judge")) {
          return { content: resultLine('{"verdicts":[{"criterion_index":0,"passed":true,"reason":"r","quote":"q"}]}', 0.01) };
        }
        const withArm = issue.assigneeAgentId === AGENT || String(names.get(String(issue.assigneeAgentId))).endsWith(" · replay");
        return { content: resultLine(withArm ? "VERDICT: REJECT" : "VERDICT: APPROVE", 0.1) };
      },
    },
  };
  const run: EvalRunRow = {
    id: "r1", company_id: COMPANY, agent_id: AGENT, tier: "heartbeat", target_company_id: COMPANY,
    scenario_ids: ["s-verdict"], repeat_override: null, status: "running", error: null, spent_usd: 0,
    requested_by: "board-user-1", created_at: "", started_at: null, finished_at: null,
  };
  const waitForIssueRun = async (issueId: string) => ({ status: "succeeded" as const, error: null, runId: `run-${issueId}` });
  return { ctx, store, run, finished, issues, status, waitForIssueRun, cloneInputs, saved, thresholds, snapshots };
}

const emptyBundledDir = () => mkdtempSync(path.join(tmpdir(), "evals-bundled-"));

describe("executeRun on the heartbeat tier", () => {
  it("never needs the lifecycle-owner runtime read, and stops listing every hire the board must approve", async () => {
    const h = fakeHost({ requiresApproval: true });
    await executeRun(h.ctx as never, h.store as never, h.waitForIssueRun, h.run, emptyBundledDir());
    expect(h.finished).toHaveLength(1);
    expect(h.finished[0]!.status).toBe("failed");
    expect(h.finished[0]!.error).not.toMatch(/lifecycle plugin/);
    expect(h.finished[0]!.error).toContain('"eval · QA Engineer · without instructions + release-checklist"');
    expect(h.finished[0]!.error).toContain('"eval · Eval Judge"');
    expect(h.issues).toEqual([]); // nothing runs before the hires are approved
  });

  it("once approved, runs both arms and the judge as eval issues and leaves the eval agents paused", async () => {
    const h = fakeHost({ requiresApproval: true });
    await executeRun(h.ctx as never, h.store as never, h.waitForIssueRun, h.run, emptyBundledDir());
    h.status.set("eval-1", "paused"); // the board approved both hires
    h.status.set("eval-2", "paused");
    h.finished.length = 0;
    await executeRun(h.ctx as never, h.store as never, h.waitForIssueRun, h.run, emptyBundledDir());
    expect(h.finished).toEqual([{ status: "completed", spent: expect.closeTo(0.21, 5), error: null }]);
    const assignees = h.issues.map((i) => i.assigneeAgentId);
    expect(assignees).toContain(AGENT);
    expect(assignees).toContain("eval-1"); // the twin
    expect(assignees).toContain("eval-2"); // the judge grades the passing 'with' attempt
    expect(h.status.get("eval-1")).toBe("paused");
    expect(h.status.get("eval-2")).toBe("paused");
    // Eval issues run as the board user who queued the run, not the company default:
    // the host resolves the AI connection's audience from the issue's responsible user.
    expect(h.issues.map((i) => (i.actor as { actorUserId?: string } | undefined)?.actorUserId)).toEqual(h.issues.map(() => "board-user-1"));
  });

  it("does not attribute eval issues to a user when no board user queued the run", async () => {
    const h = fakeHost({ requiresApproval: false });
    const nightly = { ...h.run, requested_by: "nightly" };
    await executeRun(h.ctx as never, h.store as never, h.waitForIssueRun, nightly, emptyBundledDir());
    expect(h.issues.length).toBeGreaterThan(0);
    expect(h.issues.every((i) => i.actor === undefined)).toBe(true);
  });
});

// An agent on one person's own subscription cannot run an eval issue for the
// board user who queued it ("This credential is not shared with the responsible
// user"). Its 'with' arm runs on its replay twin, a full eval copy the host puts
// on the team's shared subscription; the agent itself is never touched.
describe("agent on a personal subscription", () => {
  const delegated = { aiConnection: { provider: "anthropic", method: "subscription", mode: "delegated",
    connectionId: "55555555-5555-4555-8555-555555555555", grantId: "66666666-6666-4666-8666-666666666666" } };

  it("runs the 'with' arm on the agent's full eval copy instead of the agent", async () => {
    const h = fakeHost({ requiresApproval: false, runtimeConfig: delegated });
    await executeRun(h.ctx as never, h.store as never, h.waitForIssueRun, h.run, emptyBundledDir());
    expect(h.finished).toEqual([{ status: "completed", spent: expect.any(Number), error: null }]);
    expect(h.issues.map((i) => i.assigneeAgentId)).not.toContain(AGENT);
    expect(h.cloneInputs.map((c) => c.name)).toContain("eval · QA Engineer · replay");
    expect(h.saved).toEqual([{ scenarioId: "s-verdict", admission: "admitted" }]);
  });

  it("lists the copy among the hires the board must approve", async () => {
    const h = fakeHost({ requiresApproval: true, runtimeConfig: delegated });
    await executeRun(h.ctx as never, h.store as never, h.waitForIssueRun, h.run, emptyBundledDir());
    expect(h.finished[0]!.error).toContain('"eval · QA Engineer · replay"');
    expect(h.issues).toEqual([]);
  });

  it("keeps running the 'with' arm on the agent itself when it is on a shared subscription", async () => {
    const h = fakeHost({ requiresApproval: false, runtimeConfig: { aiConnection: { ...delegated.aiConnection, mode: "shared" } } });
    await executeRun(h.ctx as never, h.store as never, h.waitForIssueRun, h.run, emptyBundledDir());
    expect(h.issues.map((i) => i.assigneeAgentId)).toContain(AGENT);
    expect(h.cloneInputs.map((c) => c.name)).not.toContain("eval · QA Engineer · replay");
  });
});

describe("eval budget and eval agents (#13)", () => {
  it("hires every eval agent with the eval purpose", async () => {
    const h = fakeHost({ requiresApproval: false });
    await executeRun(h.ctx as never, h.store as never, h.waitForIssueRun, h.run, emptyBundledDir());
    expect(h.cloneInputs.length).toBeGreaterThan(0);
    expect(h.cloneInputs.every((c) => c.purpose === "eval")).toBe(true);
  });

  it("refuses to start when the company's monthly eval budget is spent, before hiring or creating anything", async () => {
    const h = fakeHost({ requiresApproval: false, config: { evalBudgetMonthlyUsd: 10 }, spentThisMonth: 10 });
    await executeRun(h.ctx as never, h.store as never, h.waitForIssueRun, h.run, emptyBundledDir());
    expect(h.finished).toEqual([{ status: "failed", spent: 0, error: expect.stringMatching(/monthly eval budget of \$10 is spent/) }]);
    expect(h.cloneInputs).toEqual([]);
    expect(h.issues).toEqual([]);
  });

  it("caps a run at what is left of the monthly eval budget", async () => {
    // $0.05 left: the 'with' attempt ($0.10) runs, the ablated one is refused.
    // A full run would spend $0.21 (two arms + judge).
    const h = fakeHost({ requiresApproval: false, config: { evalBudgetMonthlyUsd: 10 }, spentThisMonth: 9.95 });
    await executeRun(h.ctx as never, h.store as never, h.waitForIssueRun, h.run, emptyBundledDir());
    expect(h.finished[0]!.spent).toBeGreaterThan(0);
    expect(h.finished[0]!.spent).toBeLessThan(0.2);
  });
});

describe("scenario priority and the run cap (#15)", () => {
  // Per scenario: 'with' $0.10 + ablated $0.10; the twin fails the hard check, so the judge only grades 'with' ($0.01).
  const twoScenarios = (over: Parameters<typeof fakeHost>[0]) => {
    const h = fakeHost({ scenarios: ["s-a", "s-b"], ...over });
    return { h, run: { ...h.run, scenario_ids: ["s-a", "s-b"] } };
  };

  it("judges at the run's threshold override instead of the scenario's own (gate and re-runs at 0.8)", async () => {
    const h = fakeHost({ requiresApproval: false });
    await executeRun(h.ctx as never, h.store as never, h.waitForIssueRun, { ...h.run, threshold_override: 0.6 }, emptyBundledDir());
    expect(h.thresholds).toEqual([0.6]);
  });

  it("runs the agent's scenarios in its priority order, unprioritized ones last", async () => {
    const { h, run } = twoScenarios({ requiresApproval: false, priority: ["s-b"] });
    await executeRun(h.ctx as never, h.store as never, h.waitForIssueRun, run, emptyBundledDir());
    expect(h.saved.map((r) => r.scenarioId)).toEqual(["s-b", "s-a"]);
    expect(String(h.issues[0]!.title)).toContain("s-b");
  });

  it("records a scenario the cap cut half-way as not run, never as inconclusive, and still completes the run", async () => {
    const { h, run } = twoScenarios({ requiresApproval: false, priority: ["s-b", "s-a"], config: { maxDollarsPerRun: 0.25 } });
    await executeRun(h.ctx as never, h.store as never, h.waitForIssueRun, run, emptyBundledDir());
    expect(h.saved).toEqual([{ scenarioId: "s-b", admission: "admitted" }, { scenarioId: "s-a", admission: "not_run" }]);
    expect(h.finished).toEqual([expect.objectContaining({ status: "completed", error: null })]);
  });

  it("skips a scenario whose known cost does not fit what is left, without spending on it", async () => {
    const { h, run } = twoScenarios({
      requiresApproval: false, priority: ["s-b", "s-a"], config: { maxDollarsPerRun: 0.25 }, costPerAttempt: { "s-a": 0.1 },
    });
    await executeRun(h.ctx as never, h.store as never, h.waitForIssueRun, run, emptyBundledDir());
    expect(h.saved).toEqual([{ scenarioId: "s-b", admission: "admitted" }, { scenarioId: "s-a", admission: "not_run" }]);
    expect(h.issues.some((i) => String(i.title).includes("s-a"))).toBe(false);
    expect(h.finished[0]!.spent).toBeCloseTo(0.21, 5);
  });
});

describe("instruction snapshot for the gate's Restore button (#14)", () => {
  it("records the entry the run judged, so a later regression can offer it back", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "evals-instructions-"));
    writeFileSync(path.join(root, "AGENTS.md"), "# QA\nReject without evidence.\n");
    const h = fakeHost({ requiresApproval: false, instructionsRootPath: root });
    await executeRun(h.ctx as never, h.store as never, h.waitForIssueRun, h.run, emptyBundledDir());
    expect(h.snapshots).toEqual([{ runId: "r1", snapshot: { entryFile: "AGENTS.md", content: "# QA\nReject without evidence.\n", hash: expect.stringMatching(/^[a-f0-9]{64}$/) } }]);
    expect(h.finished[0]!.status).toBe("completed");
  });

  it("still runs when the instructions cannot be read; it just records nothing", async () => {
    const h = fakeHost({ requiresApproval: false });
    await executeRun(h.ctx as never, h.store as never, h.waitForIssueRun, h.run, emptyBundledDir());
    expect(h.snapshots).toEqual([]);
    expect(h.finished[0]!.status).toBe("completed");
  });
});
