import { describe, expect, it } from "vitest";
import type { ScenarioReport } from "@paperclipai/agent-evals-core";
import { concludeGate, GATE_REPEAT, GATE_THRESHOLD, onAgentUpdated } from "../src/gate.js";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const AGENT = "33333333-3333-4333-8333-333333333333";

function fakes(opts: { enabled?: boolean; gateScenarios?: string[]; activeGate?: boolean; agentMetadata?: Record<string, unknown> } = {}) {
  const queued: Array<Record<string, unknown>> = [];
  const verdicts: Array<{ runId: string; verdict: string; action: string | null }> = [];
  const paused: string[] = [];
  const logged: Array<Record<string, unknown>> = [];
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
    queueRun: async (run: Record<string, unknown>) => {
      queued.push(run);
    },
    setVerdict: async (runId: string, verdict: string, action: string | null) => {
      verdicts.push({ runId, verdict, action });
    },
  };
  return { ctx, store, queued, verdicts, paused, logged };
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
