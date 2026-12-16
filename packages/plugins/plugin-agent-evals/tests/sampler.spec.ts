import { describe, expect, it } from "vitest";
import { criteriaFromDescription, executeSampleRun, pickSample, queueNightlySample, sampleSize } from "../src/issue-evals/sampler.js";
import type { EvalRunRow } from "../src/store.js";

const C1 = "11111111-1111-4111-8111-111111111111";
const C2 = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-12-16T03:00:00Z");
const HOURS_AGO = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

describe("sample size and pick (#21)", () => {
  it("samples 10% of an agent's completed issues, at least one", () => {
    expect(sampleSize(0)).toBe(0);
    expect(sampleSize(1)).toBe(1);
    expect(sampleSize(4)).toBe(1);
    expect(sampleSize(30)).toBe(3);
    expect(sampleSize(46)).toBe(5);
  });

  it("picks per agent, without repeats, using the given random source", () => {
    const issues = [
      ...Array.from({ length: 20 }, (_, i) => ({ id: `a${i}`, assigneeAgentId: "A" })),
      { id: "b0", assigneeAgentId: "B" },
    ];
    const picked = pickSample(issues, () => 0);
    expect(picked.get("A")!.length).toBe(2);
    expect(new Set(picked.get("A")!.map((i) => i.id)).size).toBe(2);
    expect(picked.get("B")!.map((i) => i.id)).toEqual(["b0"]);
  });
});

describe("acceptance criteria of a real issue", () => {
  it("takes checklist items, or the lines under an acceptance / done-when heading", () => {
    expect(criteriaFromDescription("Do it.\n\n- [ ] CSV export\n- [x] One row per reading\n")).toEqual(["CSV export", "One row per reading"]);
    expect(criteriaFromDescription("Context.\n\n**Done when**\n- API returns 404\n- Docs updated\n\n## Notes\n- not a criterion")).toEqual(["API returns 404", "Docs updated"]);
    expect(criteriaFromDescription("## Critérios de aceite\n1. Exporta CSV\n2. Uma linha por leitura")).toEqual(["Exporta CSV", "Uma linha por leitura"]);
  });

  it("falls back to the request itself when the issue lists no criteria", () => {
    expect(criteriaFromDescription("Please fix the login.")).toEqual(["The delivered work does what the issue asked for"]);
  });
});

describe("nightly sampler (#21)", () => {
  function host() {
    const queued: Array<{ company_id: string; agent_id: string; scenario_ids: string[]; kind?: string; trigger?: string }> = [];
    const issue = (id: string, companyId: string, agent: string | null, completedHoursAgo: number | null, originKind?: string) => ({
      id, companyId, assigneeAgentId: agent, status: "done", originKind, completedAt: completedHoursAgo === null ? null : HOURS_AGO(completedHoursAgo),
    });
    const issues = [
      issue("i1", C1, "A", 2), issue("i2", C1, "A", 30), issue("i3", C1, "B", 5),
      issue("i4", C1, "EVAL", 1), issue("i5", C1, "A", 1, "plugin:paperclipai.plugin-agent-evals:operation:eval"), issue("i6", C1, null, 1),
      issue("j1", C2, "Z", 1),
    ];
    const ctx = {
      companies: { list: async () => [{ id: C1 }, { id: C2 }] },
      config: { get: async (companyId: string) => ({ enabled: companyId === C1 }) },
      issues: { list: async (input: { companyId: string; status?: string }) => issues.filter((i) => i.companyId === input.companyId && i.status === input.status) },
      agents: { list: async () => [{ id: "A", metadata: {} }, { id: "B", metadata: null }, { id: "EVAL", metadata: { paperclipEval: { role: "judge" } } }] },
      logger: { warn: () => undefined, info: () => undefined, error: () => undefined },
    };
    const store = { queueRun: async (run: (typeof queued)[number]) => void queued.push(run) };
    return { ctx, store, queued };
  }

  it("queues one sample run per agent with issues completed in the last 24 h, only in enabled companies, never eval work", async () => {
    const h = host();
    const n = await queueNightlySample(h.ctx as never, h.store as never, { now: NOW, rng: () => 0 });
    expect(n).toBe(2);
    expect(h.queued.map((r) => [r.company_id, r.agent_id, r.scenario_ids, r.kind, r.trigger])).toEqual([
      [C1, "A", ["i1"], "issue", "sample"],
      [C1, "B", ["i3"], "issue", "sample"],
    ]);
  });
});

describe("sample run execution (#21)", () => {
  function host(opts: { spentTonight?: number; judgeCost?: number } = {}) {
    const saved: Array<{ id: string; outcome: string; report: Record<string, unknown> }> = [];
    const finished: Array<{ status: string; spent: number; error: string | null }> = [];
    const issues: Record<string, unknown> = {
      i1: { id: "i1", companyId: C1, title: "Export CSV", description: "- [ ] CSV export", status: "done", assigneeAgentId: "A", identifier: "HUB-1" },
      i2: { id: "i2", companyId: C1, title: "Fix login", description: "Fix it.", status: "done", assigneeAgentId: "A", identifier: "HUB-2" },
      i3: { id: "i3", companyId: C1, title: "Docs", description: "Docs.", status: "done", assigneeAgentId: "A", identifier: "HUB-3" },
    };
    const ctx = {
      config: { get: async () => ({ enabled: true, evalBudgetMonthlyUsd: 50 }) },
      issues: { get: async (id: string) => issues[id] ?? null },
      logger: { warn: () => undefined, info: () => undefined, error: () => undefined },
      activity: { log: async () => undefined },
    };
    const store = {
      spentThisMonth: async () => 0,
      sampleSpentSince: async () => opts.spentTonight ?? 0,
      saveIssueResult: async (_run: string, id: string, outcome: string, report: Record<string, unknown>) => void saved.push({ id, outcome, report }),
      finishRun: async (_id: string, status: string, spent: number, error: string | null) => void finished.push({ status, spent, error }),
      evalAgents: { find: async () => null, save: async () => undefined, remove: async () => undefined },
    };
    const run = {
      id: "r1", company_id: C1, agent_id: "A", tier: "heartbeat", kind: "issue", trigger: "sample", target_company_id: C1,
      scenario_ids: ["i1", "i2", "i3"], repeat_override: null, status: "running", error: null, spent_usd: 0,
      requested_by: "nightly", created_at: NOW.toISOString(), started_at: null, finished_at: null,
    } as EvalRunRow;
    const evidence = async (_ctx: unknown, issueId: string) => ({
      comments: issueId === "i2" ? [] : [{ body: "Done: exported.", createdAt: "" }],
      actions: [], turns: 2, costUsd: 1.5, inputTokens: 10, outputTokens: 5,
    });
    const judged: string[][] = [];
    const judge = async (c: { acceptance_criteria: string[] }, _evidence: string, onCost: (usd: number) => void) => {
      judged.push(c.acceptance_criteria);
      onCost(opts.judgeCost ?? 0.5);
      return c.acceptance_criteria.map((criterion) => ({ criterion, passed: true, reason: "ok" }));
    };
    return { ctx, store, run, saved, finished, judged, evidence, judge };
  }

  it("scores each sampled issue with the judge and process checks, without re-executing it", async () => {
    const h = host();
    await executeSampleRun(h.ctx as never, h.store as never, h.run, { judge: h.judge as never, evidence: h.evidence as never, now: () => NOW.getTime() });
    expect(h.saved.map((s) => [s.id, s.outcome])).toEqual([["i1", "passed"], ["i2", "failed"], ["i3", "passed"]]);
    expect(h.judged[0]).toEqual(["CSV export"]);
    expect(h.saved[1]!.report.failures).toContain("no handoff or status comment from the agent");
    expect(h.saved[0]!.report).toMatchObject({ issueId: "i1", identifier: "HUB-1", title: "Export CSV" });
    expect(h.finished).toEqual([{ status: "completed", spent: 1.5, error: null }]);
  });

  it("stops at the $10 nightly cap: issues it cannot afford are not run", async () => {
    const h = host({ spentTonight: 7, judgeCost: 4 });
    await executeSampleRun(h.ctx as never, h.store as never, h.run, { judge: h.judge as never, evidence: h.evidence as never, now: () => NOW.getTime() });
    expect(h.saved.map((s) => [s.id, s.outcome])).toEqual([["i1", "passed"], ["i2", "not_run"], ["i3", "not_run"]]);
    expect(h.finished[0]).toMatchObject({ status: "completed", spent: 4 });
  });

  it("does not start when tonight's cap is already spent", async () => {
    const h = host({ spentTonight: 10 });
    await executeSampleRun(h.ctx as never, h.store as never, h.run, { judge: h.judge as never, evidence: h.evidence as never, now: () => NOW.getTime() });
    expect(h.judged).toEqual([]);
    expect(h.saved.every((s) => s.outcome === "not_run")).toBe(true);
  });
});
