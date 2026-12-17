import { describe, expect, it } from "vitest";
import type { ScenarioReport } from "@paperclipai/agent-evals-core";
import { concludeGate, GATE_REPEAT, GATE_THRESHOLD, gateRestore, onAgentUpdated } from "../src/gate.js";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const AGENT = "33333333-3333-4333-8333-333333333333";

function fakes(opts: { enabled?: boolean; gateScenarios?: string[]; activeGate?: boolean; agentMetadata?: Record<string, unknown>; lastGood?: { hash: string } | null } = {}) {
  const queued: Array<Record<string, unknown>> = [];
  const verdicts: Array<{ runId: string; verdict: string; action: string | null }> = [];
  const paused: string[] = [];
  const logged: Array<Record<string, unknown>> = [];
  const restored: Array<[string, string]> = [];
  const ctx = {
    config: { get: async () => ({ enabled: opts.enabled ?? true }) },
    agents: {
      get: async (id: string) => ({ id, name: "QA Engineer", status: "idle", metadata: opts.agentMetadata ?? {} }),
      pause: async (id: string) => {
        paused.push(id);
      },
    },
    activity: { log: async (entry: Record<string, unknown>) => { logged.push(entry); } },
    logger: { warn: () => undefined, info: () => undefined, error: () => undefined },
  };
  const store = {
    gateScenarios: async () => opts.gateScenarios ?? ["s-a", "s-b"],
    hasActiveGate: async () => opts.activeGate ?? false,
    lastGoodSnapshot: async () => opts.lastGood ?? null,
    markGateRestored: async (companyId: string, agentId: string) => { restored.push([companyId, agentId]); },
    queueRun: async (run: Record<string, unknown>) => {
      queued.push(run);
    },
    setVerdict: async (runId: string, verdict: string, action: string | null) => {
      verdicts.push({ runId, verdict, action });
    },
  };
  return { ctx, store, queued, verdicts, paused, logged, restored };
}

const event = (over: Record<string, unknown> = {}) => ({
  eventId: "e1", eventType: "agent.updated", occurredAt: "t", companyId: COMPANY,
  entityId: AGENT, entityType: "agent", actorType: "user", actorId: "user-rafael",
  payload: { sourceAction: "agent.instructions_file_updated" }, ...over,
});

const report = (scenarioId: string, admission: ScenarioReport["admission"]) => ({ scenarioId, admission }) as ScenarioReport;

describe("eval gate on agent changes (#14)", () => {
  it("runs at the agreed statistics: repeat 5, threshold 0.8 (#15)", () => {
    expect([GATE_REPEAT, GATE_THRESHOLD]).toEqual([5, 0.8]);
  });

  it("queues a gate run of the agent's admitted scenarios, both arms, repeat 5, on behalf of the editor", async () => {
    const f = fakes();
    await onAgentUpdated(f.ctx as never, f.store as never, event() as never);
    expect(f.queued).toEqual([expect.objectContaining({
      company_id: COMPANY, agent_id: AGENT, tier: "heartbeat", scenario_ids: ["s-a", "s-b"],
      repeat_override: GATE_REPEAT, threshold_override: GATE_THRESHOLD, requested_by: "user-rafael", trigger: "gate",
    })]);
  });

  it("ignores changes the plugin made itself, so a pause or rollback never re-triggers the gate", async () => {
    const f = fakes();
    await onAgentUpdated(f.ctx as never, f.store as never, event({ actorType: "plugin", actorId: "plugin-evals" }) as never);
    expect(f.queued).toEqual([]);
  });

  it("ignores eval agents (twins, the judge)", async () => {
    const f = fakes({ agentMetadata: { paperclipEval: { pluginKey: "k" } } });
    await onAgentUpdated(f.ctx as never, f.store as never, event() as never);
    expect(f.queued).toEqual([]);
  });

  it("queues nothing when the agent has no admitted scenario, the plugin is off, or a gate is already queued or running", async () => {
    for (const opts of [{ gateScenarios: [] }, { enabled: false }, { activeGate: true }]) {
      const f = fakes(opts);
      await onAgentUpdated(f.ctx as never, f.store as never, event() as never);
      expect(f.queued).toEqual([]);
    }
  });

  it("pauses the agent and records it when any gated scenario regressed", async () => {
    const f = fakes();
    const run = { id: "r1", company_id: COMPANY, agent_id: AGENT, trigger: "gate" };
    expect(await concludeGate(f.ctx as never, f.store as never, run as never, [report("s-a", "admitted"), report("s-b", "regressed")])).toBe("regressed");
    expect(f.paused).toEqual([AGENT]);
    expect(f.verdicts).toEqual([{ runId: "r1", verdict: "regressed", action: "paused" }]);
    expect(f.logged[0]).toMatchObject({ entityId: AGENT, message: expect.stringContaining("s-b") });
  });

  it("leaves the agent running when nothing regressed; inconclusive is reported, not acted on", async () => {
    const f = fakes();
    const run = { id: "r1", company_id: COMPANY, agent_id: AGENT, trigger: "gate" };
    expect(await concludeGate(f.ctx as never, f.store as never, run as never, [report("s-a", "admitted")])).toBe("passed");
    expect(await concludeGate(f.ctx as never, f.store as never, run as never, [report("s-a", "admitted"), report("s-b", "inconclusive")])).toBe("inconclusive");
    expect(f.paused).toEqual([]);
    expect(f.verdicts.map((v) => v.verdict)).toEqual(["passed", "inconclusive"]);
  });

  it("does not count scenarios the cap left not run: passed when everything that ran passed, inconclusive when nothing ran (#15)", async () => {
    const f = fakes();
    const run = { id: "r1", company_id: COMPANY, agent_id: AGENT, trigger: "gate" };
    expect(await concludeGate(f.ctx as never, f.store as never, run as never, [report("s-a", "admitted"), report("s-b", "not_run")])).toBe("passed");
    expect(await concludeGate(f.ctx as never, f.store as never, run as never, [report("s-a", "not_run")])).toBe("inconclusive");
    expect(f.paused).toEqual([]);
  });

  it("does nothing for runs that are not gate runs", async () => {
    const f = fakes();
    const run = { id: "r1", company_id: COMPANY, agent_id: AGENT, trigger: "manual" };
    expect(await concludeGate(f.ctx as never, f.store as never, run as never, [report("s-a", "regressed")])).toBeNull();
    expect(f.paused).toEqual([]);
  });
});

describe("restoring the last good instructions after a regression (#14)", () => {
  const GOOD = "9".repeat(64);
  const BAD = "1".repeat(64);

  it("does not gate a save that puts back the last good instructions, so the Restore button never re-queues a $25 run", async () => {
    const f = fakes({ lastGood: { hash: GOOD } });
    await onAgentUpdated(f.ctx as never, f.store as never, event({ payload: { sourceAction: "agent.files_updated", path: "AGENTS.md", contentHash: GOOD, source: "board" } }) as never);
    expect(f.queued).toEqual([]);
    // The regressed gate run now reads "paused, restored" on the agent's Evals tab.
    expect(f.restored).toEqual([[COMPANY, AGENT]]);
  });

  it("still gates any other instruction save", async () => {
    const f = fakes({ lastGood: { hash: GOOD } });
    await onAgentUpdated(f.ctx as never, f.store as never, event({ payload: { sourceAction: "agent.files_updated", path: "AGENTS.md", contentHash: BAD, source: "board" } }) as never);
    expect(f.queued).toHaveLength(1);
  });

  const run = (over: Record<string, unknown> = {}) => ({
    id: "gate-1", company_id: COMPANY, agent_id: AGENT, trigger: "gate", verdict: "regressed", status: "completed",
    created_at: "2026-12-16T12:00:00Z", instructions_entry_file: "AGENTS.md", instructions_hash: BAD, ...over,
  });
  const restoreStore = (gateRun: Record<string, unknown> | null, good: Record<string, unknown> | null) => {
    const asked: unknown[] = [];
    return {
      asked,
      getRun: async () => gateRun,
      lastGoodSnapshot: async (...args: unknown[]) => { asked.push(args); return good; },
    };
  };

  it("offers the newest good snapshot older than the regressed gate run, based on what the gate judged", async () => {
    const s = restoreStore(run(), { run_id: "admit-1", created_at: "2026-12-15T09:00:00Z", entry_file: "AGENTS.md", content: "# good", hash: GOOD });
    expect(await gateRestore(s as never, COMPANY, "gate-1")).toEqual({
      available: true, agentId: AGENT, entryFile: "AGENTS.md", content: "# good", hash: GOOD, baseHash: BAD,
      fromRunId: "admit-1", fromRunAt: "2026-12-15T09:00:00Z",
    });
    expect(s.asked).toEqual([[COMPANY, AGENT, "2026-12-16T12:00:00Z"]]);
  });

  it("says why when nothing can be restored", async () => {
    const good = { run_id: "admit-1", created_at: "t", entry_file: "AGENTS.md", content: "# good", hash: GOOD };
    const cases: Array<[Record<string, unknown> | null, Record<string, unknown> | null, RegExp]> = [
      [null, good, /not found/],
      [run({ trigger: "manual" }), good, /not a gate run/],
      [run({ verdict: "passed" }), good, /did not regress/],
      [run({ instructions_hash: null }), good, /recorded no instructions/],
      [run(), null, /no earlier run recorded good instructions/],
      [run(), { ...good, hash: BAD }, /already/],
      [run(), { ...good, entry_file: "ROLE.md" }, /entry file changed/],
      [run({ action_taken: "paused, restored" }), good, /already restored/],
    ];
    for (const [gateRun, last, reason] of cases) {
      expect(await gateRestore(restoreStore(gateRun, last) as never, COMPANY, "gate-1")).toEqual({ available: false, reason: expect.stringMatching(reason) });
    }
  });
});
