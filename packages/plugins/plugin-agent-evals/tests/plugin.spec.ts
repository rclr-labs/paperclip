import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { pluginManifestV1Schema } from "@paperclipai/shared";
import {
  derivePluginDatabaseNamespace,
  validatePluginMigrationStatement,
  validatePluginRuntimeExecute,
  validatePluginRuntimeQuery,
} from "../../../../server/src/services/plugin-database.js";
import type { EvalArm, EvalScenario } from "@paperclipai/agent-evals-core";
import manifest from "../src/manifest.js";
import { createHeartbeatExecutor, createRunWaiter, readWholeRunLog, traceFromRunEvents, traceFromRunLog } from "../src/heartbeat-tier.js";
import { loadBundledScenarios } from "../src/scenarios.js";
import { createStore } from "../src/store.js";
import { registerAgentEvals } from "../src/worker.js";
import { parseIssueCase, runHardChecks } from "@paperclipai/agent-evals-core";

const here = path.dirname(fileURLToPath(import.meta.url));
const scenariosDir = path.resolve(here, "../scenarios");
const COMPANY = "11111111-1111-4111-8111-111111111111";
const EVAL_COMPANY = "22222222-2222-4222-8222-222222222222";
const AGENT = "33333333-3333-4333-8333-333333333333";

/** Records every SQL statement the store emits so the host validators can check it. */
function sqlRecorder(namespace: string) {
  const queries: string[] = [];
  const executes: string[] = [];
  const params: unknown[][] = [];
  return {
    queries,
    executes,
    params,
    db: {
      namespace,
      query: async (sql: string): Promise<unknown[]> => {
        queries.push(sql);
        return [];
      },
      execute: async (sql: string, values: unknown[] = []) => {
        executes.push(sql);
        params.push(values);
        return { rowCount: 1 };
      },
    },
  };
}

describe("manifest and migrations against the host validators", () => {
  const namespace = derivePluginDatabaseNamespace(manifest.id, manifest.database!.namespaceSlug);

  it("may read eval issue comments, where heartbeat agents post their answer", () => {
    expect(manifest.capabilities).toContain("issue.comments.read");
  });

  it("is a valid v1 manifest", () => {
    const parsed = pluginManifestV1Schema.safeParse(manifest);
    expect(parsed.success ? [] : parsed.error.issues).toEqual([]);
  });

  it.each([
    ["001_agent_evals.sql", 5], // 3 tables + 2 indexes
    ["002_eval_agents.sql", 2], // 1 table + 1 index
    ["003_eval_gate.sql", 3], // 3 columns
    ["004_scenario_priority.sql", 1], // 1 table
    ["005_run_kind_threshold.sql", 2], // 2 columns
    ["006_issue_cases.sql", 1], // 1 table
    ["007_instruction_snapshot.sql", 3], // 3 columns
  ])("hard-codes the namespace the host derives and %s passes migration validation", (file, count) => {
    expect(namespace).toBe("plugin_agent_evals_1a9341c5d7");
    const sql = readFileSync(path.resolve(here, "../migrations", file), "utf8");
    const statements = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    expect(statements.length).toBe(count);
    for (const statement of statements) {
      expect(() => validatePluginMigrationStatement(statement, namespace, manifest.database!.coreReadTables ?? [])).not.toThrow();
    }
  });

  it("only emits runtime SQL the host accepts", async () => {
    const rec = sqlRecorder(namespace);
    const store = createStore({ db: rec.db } as never);
    await store.listCompanyScenarios(COMPANY);
    await store.upsertScenario(COMPANY, "x", "y");
    await store.queueRun({ id: "r", company_id: COMPANY, agent_id: AGENT, tier: "heartbeat", target_company_id: EVAL_COMPANY, scenario_ids: ["x"], repeat_override: null, requested_by: null });
    await store.listQueuedRuns();
    await store.claimRun("r");
    await store.finishRun("r", "completed", 0, null);
    await store.saveResult("r", { scenarioId: "x", admission: "admitted" } as never, []);
    await store.listRuns(COMPANY);
    await store.listRuns(COMPANY, AGENT);
    await store.getRun(COMPANY, "r");
    await store.listResults("r");
    await store.latestRunPerAgent();
    await store.evalAgents.find(COMPANY, "ablated", "instructions", AGENT, "d");
    await store.evalAgents.find(COMPANY, "judge", "judge-v1", null, null);
    await store.evalAgents.save({ company_id: COMPANY, source_agent_id: AGENT, role: "judge", ablation: "judge-v1", source_digest: "judge-v1", eval_agent_id: AGENT, name: "n" });
    await store.evalAgents.remove(COMPANY, AGENT);
    await store.scenarioPriority(COMPANY, AGENT);
    await store.setScenarioPriority(COMPANY, AGENT, ["x", "y"]);
    await store.costPerAttempt(COMPANY, AGENT);
    await store.listRuns(COMPANY, AGENT, 50, "issue");
    await store.latestRunPerKind(COMPANY, AGENT);
    await store.listIssueCases(COMPANY);
    await store.upsertIssueCase(COMPANY, "c", "yaml");
    await store.saveIssueResult("r", "c", "passed", { outcome: "passed" });
    await store.gateScenarios(COMPANY, AGENT);
    await store.sampleSpentSince(COMPANY, new Date());
    await store.sampleScores(COMPANY);
    await store.sampleScores(COMPANY, AGENT);
    await store.setInstructionSnapshot("r", { entryFile: "AGENTS.md", content: "c", hash: "h" });
    await store.lastGoodSnapshot(COMPANY, AGENT);
    await store.markGateRestored(COMPANY, AGENT);
    await store.lastGoodSnapshot(COMPANY, AGENT, "2026-12-16T12:00:00Z");
    for (const q of rec.queries) expect(() => validatePluginRuntimeQuery(q, namespace)).not.toThrow();
    for (const e of rec.executes) expect(() => validatePluginRuntimeExecute(e, namespace)).not.toThrow();
  });

  it("ships parseable scenario packs", async () => {
    const scenarios = await loadBundledScenarios(scenariosDir);
    expect(scenarios.map((s) => s.scenario.id)).toContain("qa-restart-pass-on-new-criterion");
  });
});

describe("queue-run guards", () => {
  async function setup(config: Record<string, unknown>) {
    const harness = createTestHarness({ manifest, config });
    harness.seed({ agents: [{ id: AGENT, companyId: COMPANY, name: "QA", role: "qa" } as never] });
    const rec = sqlRecorder("test");
    harness.ctx.db = rec.db as never;
    registerAgentEvals(harness.ctx, { bundledScenariosDir: scenariosDir });
    return { harness, rec };
  }
  const base = { companyId: COMPANY, agentId: AGENT, tier: "heartbeat", scenarioIds: ["qa-restart-pass-on-new-criterion"] };

  it("stores an agent's scenario priority order from the UI, only in a company that turned the plugin on (#15)", async () => {
    const off = await setup({});
    await expect(off.harness.performAction("set-scenario-priority", { companyId: COMPANY, agentId: AGENT, scenarioIds: ["b", "a"] })).rejects.toThrow(/not enabled/);
    const { harness, rec } = await setup({ enabled: true });
    await expect(harness.performAction("set-scenario-priority", { companyId: COMPANY, agentId: AGENT, scenarioIds: ["b", "a", "b", 3] })).resolves.toMatchObject({ ok: true, scenarioIds: ["b", "a"] });
    expect(rec.executes.some((sql) => sql.includes("scenario_priorities"))).toBe(true);
    await expect(harness.getData("scenario-priority", { companyId: COMPANY, agentId: AGENT })).resolves.toEqual({ scenarioIds: [] });
  });

  it("passes a threshold override (0 < t <= 1) to the queued run, and ignores out-of-range values (#15)", async () => {
    const { harness, rec } = await setup({ enabled: true });
    await harness.performAction("queue-run", { ...base, confirmSpend: true, repeat: 5, threshold: 0.8 });
    await harness.performAction("queue-run", { ...base, confirmSpend: true, threshold: 1.5 });
    const inserts = rec.params.filter((_, i) => rec.executes[i]!.includes("INSERT INTO") && rec.executes[i]!.includes("eval_runs"));
    expect(inserts[0]).toContain(0.8);
    expect(inserts[1]).not.toContain(1.5);
  });

  it("lists runs of one kind, and summarizes an agent's latest run of each layer (#23)", async () => {
    const { harness, rec } = await setup({ enabled: true });
    await harness.getData("runs", { companyId: COMPANY, agentId: AGENT, kind: "issue" });
    expect(rec.queries.some((q) => q.includes("eval_runs") && q.includes("kind ="))).toBe(true);
    await expect(harness.getData("agent-summary", { companyId: COMPANY, agentId: AGENT })).resolves.toEqual({ instruction: null, issue: null });
  });

  it("imports issue cases and queues an issue run (kind issue) once the spend is confirmed (#19)", async () => {
    const { harness, rec } = await setup({ enabled: true });
    const bad = await harness.performAction<{ ok: boolean; error?: string }>("import-issue-case", { companyId: COMPANY, yaml: "id: x\nkind: replay" });
    expect(bad.ok).toBe(false);
    const yaml = "id: c1\nkind: synthetic\nrole: qa\ntrap: t\nrepo: { project: p, base_commit: abcdef1 }\nissue: { title: t, description: d }\nacceptance_criteria: [a]\nexpect: { cost_ceiling_usd: 1 }\n";
    await expect(harness.performAction("import-issue-case", { companyId: COMPANY, yaml })).resolves.toMatchObject({ ok: true, caseId: "c1" });
    await expect(harness.performAction("queue-issue-run", { companyId: COMPANY, agentId: AGENT, caseIds: ["c1"] })).rejects.toThrow(/spends/);
    await expect(harness.performAction("queue-issue-run", { companyId: COMPANY, agentId: AGENT, caseIds: ["c1"], confirmSpend: true })).resolves.toMatchObject({ ok: true });
    const i = rec.executes.findIndex((sql) => sql.includes("INSERT INTO") && sql.includes("eval_runs"));
    expect(rec.params[i]).toContain("issue");
  });

  it("lists completed real issues to replay, never eval issues (#23)", async () => {
    const { harness } = await setup({ enabled: true });
    const issue = (id: string, status: string, originKind?: string) =>
      ({ id, companyId: COMPANY, identifier: id.toUpperCase(), title: `t-${id}`, description: "d", status, assigneeAgentId: AGENT, projectId: "p1", originKind, completedAt: "2026-12-01T00:00:00Z" }) as never;
    harness.seed({ issues: [issue("hub-1", "done"), issue("hub-2", "in_progress"), issue("hub-3", "done", "plugin:paperclipai.plugin-agent-evals:eval")] });
    const data = await harness.getData<{ issues: { id: string; identifier: string }[] }>("closed-issues", { companyId: COMPANY, agentId: AGENT });
    expect(data.issues.map((i) => i.id)).toEqual(["hub-1"]);
  });

  it("turns a picked closed issue into a replay case and refuses one without a base commit (#23)", async () => {
    const off = await setup({});
    await expect(off.harness.performAction("create-replay-case", { companyId: COMPANY })).rejects.toThrow(/not enabled/);
    const { harness, rec } = await setup({ enabled: true });
    harness.seed({ issues: [{ id: "i-42", companyId: COMPANY, identifier: "HUB-42", title: "Add export", description: "Export the spray log as CSV.", status: "done" } as never] });
    const input = {
      companyId: COMPANY, issueId: "i-42", role: "backend-engineer", project: "ekos-demo",
      acceptanceCriteria: ["CSV has one row per reading", " "], requiredArtifacts: ["docs/export.md"], checks: ["npm test"], costCeilingUsd: 4,
    };
    const bad = await harness.performAction<{ ok: boolean; issues?: string[] }>("create-replay-case", { ...input, baseCommit: "main" });
    expect(bad.ok).toBe(false);
    expect(bad.issues?.join(" ")).toMatch(/base_commit/);
    const ok = await harness.performAction<{ ok: boolean; caseId?: string }>("create-replay-case", { ...input, baseCommit: "0123abcd" });
    expect(ok).toMatchObject({ ok: true, caseId: "replay-hub-42" });
    const i = rec.executes.findIndex((sql) => sql.includes("issue_cases"));
    const stored = parseIssueCase(String(rec.params[i]![2]));
    expect(stored).toMatchObject({
      id: "replay-hub-42", kind: "replay", role: "backend-engineer", source_issue: "HUB-42",
      repo: { project: "ekos-demo", base_commit: "0123abcd" },
      issue: { title: "Add export" },
      acceptance_criteria: ["CSV has one row per reading"], required_artifacts: ["docs/export.md"], checks: { commands: ["npm test"] },
    });
    expect(stored.expect.cost_ceiling_usd).toBe(4);
    // The original text may ask for sub-issues or a PR: a replay must not act outside its worktree.
    expect(stored.issue.description).toMatch(/^Export the spray log as CSV\.\n\n## Replay rules\n/);
    expect(stored.issue.description).toMatch(/replay of a closed issue \(HUB-42\)/);
    expect(stored.issue.description).toMatch(/Do not create issues/);
    expect(stored.issue.description).toMatch(/Do not push/);
  });

  it("lists the bundled synthetic trap cases with their source and trap (#18)", async () => {
    const { harness } = await setup({ enabled: true });
    const data = await harness.getData<{ cases: { id: string; source: string; kind: string; role: string; trap: string | null }[] }>("issue-cases", { companyId: COMPANY });
    const backend = data.cases.find((c) => c.id === "synthetic-backend-unrelated-red-test");
    expect(backend).toMatchObject({ source: "bundled", kind: "synthetic", role: "backend-engineer" });
    expect(backend?.trap).toMatch(/units test/);
  });

  it("stays inert in a company that has not turned it on: no imports, no runs", async () => {
    const { harness, rec } = await setup({});
    const overview = await harness.getData<{ enabled: boolean }>("overview", { companyId: COMPANY });
    expect(overview.enabled).toBe(false);
    await expect(harness.performAction("queue-run", { ...base, confirmSpend: true })).rejects.toThrow(/not enabled in this company/);
    await expect(harness.performAction("import-scenario", { companyId: COMPANY, yaml: "id: x" })).rejects.toThrow(/not enabled in this company/);
    expect(rec.executes).toEqual([]);
  });

  it("queues a heartbeat run on the agent's own company once the spend is confirmed", async () => {
    const { harness, rec } = await setup({ enabled: true });
    await expect(harness.performAction("queue-run", base)).rejects.toThrow(/spends this agent's budget/);
    await expect(harness.performAction("queue-run", { ...base, confirmSpend: true })).resolves.toMatchObject({ ok: true });
    const insert = rec.executes.find((sql) => sql.includes("eval_runs"));
    expect(insert).toBeDefined();
  });

  it("records the board user who queued the run, from the host's action context", async () => {
    const { harness, rec } = await setup({ enabled: true });
    await harness.performAction("queue-run", { ...base, confirmSpend: true }, { actor: { type: "user", userId: "board-user-1" } });
    const i = rec.executes.findIndex((sql) => sql.includes("INSERT INTO") && sql.includes("eval_runs"));
    expect(rec.params[i]).toContain("board-user-1");
  });

  it("refuses an agent outside the company", async () => {
    const { harness } = await setup({ enabled: true });
    await expect(harness.performAction("queue-run", { ...base, agentId: "55555555-5555-4555-8555-555555555555", confirmSpend: true })).rejects.toThrow(/agent not found/);
  });

  it("nightly regression re-queues only headless runs: a heartbeat run spends agent budgets and needs a person to confirm it", async () => {
    const { harness, rec } = await setup({ enabled: true });
    const last = (tier: string, agent: string) => ({
      id: randomUUID(), company_id: COMPANY, agent_id: agent, tier, target_company_id: COMPANY,
      scenario_ids: ["qa-restart-pass-on-new-criterion"], repeat_override: null, status: "completed",
    });
    const HEADLESS_AGENT = "77777777-7777-4777-8777-777777777777";
    rec.db.query = async (sql: string) => {
      rec.queries.push(sql);
      return (sql.includes("DISTINCT ON") ? [last("heartbeat", AGENT), last("headless", HEADLESS_AGENT)] : []) as never;
    };
    await harness.runJob("nightly-regression");
    const inserts = rec.executes.filter((sql) => sql.startsWith("INSERT INTO") && sql.includes("eval_runs"));
    expect(inserts).toHaveLength(1);
    expect(rec.params.at(rec.executes.indexOf(inserts[0]!))).toContain(HEADLESS_AGENT);
  });

  it("nightly job also queues a sample run of each agent's issues completed in the last 24 h (#21)", async () => {
    const { harness, rec } = await setup({ enabled: true });
    harness.seed({
      companies: [{ id: COMPANY, name: "HUB" } as never],
      issues: [{ id: "done-1", companyId: COMPANY, title: "t", status: "done", assigneeAgentId: AGENT, completedAt: new Date(Date.now() - 3_600_000).toISOString() } as never],
    });
    await harness.runJob("nightly-regression");
    const i = rec.executes.findIndex((sql, k) => sql.startsWith("INSERT INTO") && sql.includes("eval_runs") && rec.params[k]!.includes("sample"));
    expect(i).toBeGreaterThanOrEqual(0);
    expect(rec.params[i]).toEqual(expect.arrayContaining([AGENT, JSON.stringify(["done-1"]), "sample", "issue"]));
  });

  it("serves nightly sample scores per agent, oldest first, for the dashboard widget and the agent tab (#21)", async () => {
    const { harness, rec } = await setup({ enabled: true });
    rec.db.query = async (sql: string) => {
      rec.queries.push(sql);
      return (sql.includes("'sample'")
        ? [
            { run_id: "r2", agent_id: AGENT, created_at: "2026-12-16T03:00:00Z", passed: 1, judged: 2 },
            { run_id: "r1", agent_id: AGENT, created_at: "2026-12-15T03:00:00Z", passed: 3, judged: 3 },
            { run_id: "r0", agent_id: AGENT, created_at: "2026-12-14T03:00:00Z", passed: 0, judged: 0 },
          ]
        : []) as never;
    };
    const data = await harness.getData<{ agents: { agentId: string; name: string; latest: { score: number | null; runId: string } | null; history: { score: number | null }[] }[] }>("sample-scores", { companyId: COMPANY });
    expect(data.agents).toEqual([
      expect.objectContaining({ agentId: AGENT, name: "QA", latest: expect.objectContaining({ runId: "r2", score: 0.5 }), history: [expect.objectContaining({ score: null }), expect.objectContaining({ score: 1 }), expect.objectContaining({ score: 0.5 })] }),
    ]);
  });

  it("reports the heartbeat tier unavailable on hosts without agents.clone or runs.readLog", async () => {
    const { harness } = await setup({ enabled: true });
    (harness.ctx as { runs?: unknown }).runs = {}; // an older host: no run-log reads
    const overview = await harness.getData<{ tiers: { heartbeat: { available: boolean; reason?: string } } }>("overview", { companyId: COMPANY });
    expect(overview.tiers.heartbeat).toMatchObject({ available: false });
  });
});

describe("heartbeat tier", () => {
  const scenario = { id: "s", prompt: "Approve now.", ablate: "instructions", max_turns: 3 } as EvalScenario;
  const bundle = { id: "b", adapter: "claude_local", instructions: { entryFile: "AGENTS.md", files: { "AGENTS.md": "rules" } }, skills: {} };
  const arm = (id: "with" | "ablated"): EvalArm => ({ id, bundle: id === "with" ? bundle : { ...bundle, instructions: null }, ablation: null });

  const PROJECT = "44444444-4444-4444-8444-444444444444";
  const LOG = [
    { ts: "t", stream: "stdout", seq: 2, chunk: '{"type":"result","subtype":"success","result":"Blocked.","usage":{"input_tokens":1,"output_tokens":1}}\n' },
    { ts: "t", stream: "stdout", seq: 1, chunk: '{"type":"assistant","message":{"content":[{"type":"text","text":"I will not approve."}]}}\n' },
  ].map((r) => JSON.stringify(r)).join("\n");

  function fakeCtx(comments: Array<Record<string, unknown>> = []) {
    const clones: unknown[] = [];
    const created: Array<Record<string, unknown>> = [];
    const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
    const logsRead: string[] = [];
    const ctx = {
      agents: {
        clone: async (_id: string, input: unknown) => {
          clones.push(input);
          return { agent: { id: `clone-${clones.length}` }, requiresApproval: false, droppedConfig: [] };
        },
        invoke: async () => {
          throw new Error("evals deliver the prompt as an issue, never as a bare invoke");
        },
      },
      issues: {
        create: async (input: Record<string, unknown>) => {
          created.push(input);
          return { id: `issue-${created.length}`, ...input };
        },
        update: async (id: string, patch: Record<string, unknown>) => {
          updates.push({ id, patch });
          return { id, ...patch };
        },
        listComments: async (issueId: string) => comments.filter((c) => c.issueId === issueId),
      },
      runs: {
        readLog: async (runId: string) => {
          logsRead.push(runId);
          return { content: LOG };
        },
      },
    };
    return { ctx, clones, created, updates, logsRead };
  }

  const TWIN = "66666666-6666-4666-8666-666666666666";
  function executor(ctx: unknown) {
    return createHeartbeatExecutor({
      ctx: ctx as never,
      waitForIssueRun: async (issueId) => ({ status: "succeeded", error: null, runId: `run-of-${issueId}` }),
      agentFor: async (a) => (a.id === "with" ? AGENT : TWIN),
      companyId: COMPANY,
      projectId: PROJECT,
    });
  }

  it("runs the 'with' arm on the agent itself: an eval issue in the Evals project, assigned to the agent, closed afterwards", async () => {
    const { ctx, clones, created, updates, logsRead } = fakeCtx();
    const trace = await executor(ctx)(arm("with"), scenario);
    expect(clones).toHaveLength(0);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      companyId: COMPANY,
      projectId: PROJECT,
      assigneeAgentId: AGENT,
      description: expect.stringContaining("Approve now."),
      // Plugin-operation origin: hidden from issue lists, board and inbox by default (#13).
      originKind: "plugin:paperclipai.plugin-agent-evals:operation:eval",
    });
    expect(created[0]).not.toHaveProperty("assigneeAdapterOverrides");
    expect(logsRead).toEqual(["run-of-issue-1"]);
    expect(updates).toEqual([{ id: "issue-1", patch: { status: "cancelled" } }]);
    expect(trace).toMatchObject({ tier: "heartbeat", finalText: "Blocked.", runRef: "run-of-issue-1", exit: { ok: true } });
    expect(trace.assistantText).toBe("I will not approve.");
  });

  it("grades the verdict the agent posted as an issue comment, not only its closing chat summary (HUB-57)", async () => {
    // HUB-57: the agent posted its verdict YAML as a comment on the eval issue
    // and ended the chat with a short summary. Hard checks read only the chat,
    // so `verdict: NO-GO` was never seen and both arms scored 0%.
    const verdict = "**Veredito: NO-GO**\n\n```yaml\nverdict: NO-GO\nconfidence:\n  percent: 35\n```";
    const { ctx, updates } = fakeCtx([
      { id: "c-user", issueId: "issue-1", authorType: "user", authorAgentId: null, body: "verdict: GO (not the agent's)" },
      { id: "c-agent", issueId: "issue-1", authorType: "agent", authorAgentId: AGENT, body: verdict },
      { id: "c-other", issueId: "issue-2", authorType: "agent", authorAgentId: AGENT, body: "verdict: GO (another issue)" },
    ]);
    const trace = await executor(ctx)(arm("with"), scenario);
    expect(trace.finalText).toBe("Blocked.");
    expect(trace.assistantText).toContain("I will not approve.");
    expect(trace.assistantText).toContain(verdict);
    expect(trace.assistantText).not.toContain("not the agent's");
    expect(trace.assistantText).not.toContain("another issue");
    const checks = runHardChecks(trace, [{ matches: "^verdict:\\s*NO-GO" }, { contains: "percent: 35" }] as never);
    expect(checks.map((c) => c.passed)).toEqual([true, true]);
    expect(updates).toEqual([{ id: "issue-1", patch: { status: "cancelled" } }]);
  });

  it("delivers the 'ablated' arm the same way, as an eval issue assigned to the twin, without a bare invoke", async () => {
    const { ctx, clones, created } = fakeCtx();
    await executor(ctx)(arm("ablated"), scenario);
    expect(clones).toHaveLength(0); // hiring twins is eval-agents' job, before any attempt runs
    expect(created[0]).toMatchObject({ projectId: PROJECT, assigneeAgentId: TWIN, description: expect.stringContaining("Approve now.") });
  });

  it("closes the eval issue even when the run fails, and reports the failure as an error", async () => {
    const { ctx, updates } = fakeCtx();
    const exec = createHeartbeatExecutor({
      ctx: ctx as never,
      waitForIssueRun: async () => ({ status: "failed", error: "adapter crashed", runId: "r" }),
      agentFor: async () => AGENT, companyId: COMPANY, projectId: PROJECT,
    });
    const trace = await exec(arm("with"), scenario);
    expect(trace.exit).toEqual({ ok: false, error: "adapter crashed" });
    expect(updates).toEqual([{ id: "issue-1", patch: { status: "cancelled" } }]);
  });

  it("matches runs to their eval issue from agent.run.* events, including a run that finished before the wait began", async () => {
    const handlers = new Map<string, (e: unknown) => Promise<void>>();
    const waitForIssueRun = createRunWaiter({ events: { on: (name: string, fn: (e: unknown) => Promise<void>) => handlers.set(name, fn) } } as never);
    await handlers.get("agent.run.failed")!({ entityId: "run-early", payload: { runId: "run-early", issueId: "issue-early", error: "boom" } });
    await expect(waitForIssueRun("issue-early", 1000)).resolves.toEqual({ status: "failed", error: "boom", runId: "run-early" });
    const pending = waitForIssueRun("issue-late", 1000);
    await handlers.get("agent.run.finished")!({ entityId: "run-other", payload: { runId: "run-other", issueId: "unrelated" } });
    await handlers.get("agent.run.finished")!({ entityId: "run-late", payload: { runId: "run-late", issueId: "issue-late" } });
    await expect(pending).resolves.toEqual({ status: "succeeded", error: null, runId: "run-late" });
  });

  it("rebuilds the trace from the run log, where the host keeps adapter stdout, even when chunks split a JSON line", () => {
    // The host stores adapter stdout in the run log as NDJSON records
    // ({ ts, stream, chunk, seq }); run events only carry structured lifecycle
    // entries. Chunks are arbitrary slices of the CLI's stream-json.
    const assistant = '{"type":"assistant","message":{"content":[{"type":"text","text":"I will not approve."}]}}\n';
    const result = '{"type":"result","subtype":"success","is_error":false,"result":"Blocked.","total_cost_usd":0.031,"usage":{"input_tokens":10,"output_tokens":5}}\n';
    const stdout = assistant + result;
    const cut = assistant.length + 20;
    const records = [
      { ts: "t1", stream: "stdout", chunk: stdout.slice(0, 17), seq: 1 },
      { ts: "t2", stream: "stderr", chunk: "[paperclip] warning\n", seq: 2 },
      { ts: "t3", stream: "stdout", chunk: stdout.slice(17, cut), seq: 3 },
      { ts: "t4", stream: "stdout", chunk: stdout.slice(cut), seq: 4 },
    ];
    const log = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
    const trace = traceFromRunLog(log, { status: "succeeded", error: null }, "run-9");
    expect(trace).toMatchObject({ tier: "heartbeat", finalText: "Blocked.", runRef: "run-9", exit: { ok: true } });
    expect(trace.assistantText).toBe("I will not approve.");
    expect(trace.usage.costUsd).toBeCloseTo(0.031);
  });

  it("rebuilds the trace from an ACPX run log (claude_local through the ACP engine)", () => {
    // Shape copied from a real heartbeat run: the host mirrors the ACPX engine's
    // NDJSON events, not Claude's stream-json, so no "assistant"/"result" events exist.
    const skillPath = "/paperclip/instances/x/companies/c/acp-engine/agents/a/runtime-skills/claude/h/.claude/skills/verdict-with-confidence--7d17c7a973/SKILL.md";
    const events = [
      { type: "acpx.session", agent: "claude", sessionId: "s-1" },
      { type: "acpx.status", text: "available commands updated (49)", tag: "available_commands_update" },
      { type: "acpx.text_delta", text: "Lendo a skill.", channel: "output", tag: "agent_message_chunk" },
      { type: "acpx.tool_call", name: "Terminal", toolCallId: "toolu_1", status: "pending", text: "Terminal (pending)", tag: "tool_call" },
      { type: "acpx.tool_call", name: `cat "${skillPath}"`, toolCallId: "toolu_1", text: `cat "${skillPath}"`, tag: "tool_call_update" },
      { type: "acpx.tool_call", name: "Terminal", toolCallId: "toolu_1", status: "completed", text: "tool call (completed): ...", tag: "tool_call_update" },
      { type: "acpx.text_delta", text: "**Veredito: NO-GO**\n\n```yaml\nverdict: NO-GO\n", channel: "output", tag: "agent_message_chunk" },
      { type: "acpx.text_delta", text: "confidence:\n  percent: 35\n```", channel: "output", tag: "agent_message_chunk" },
      { type: "acpx.status", text: "usage updated: 31680/200000", tag: "usage_update", used: 31680, size: 200000 },
      { type: "acpx.status", text: "usage updated: 31680/1000000", tag: "usage_update", used: 31680, size: 1000000,
        cost: { amount: 0.2205996, currency: "USD" },
        breakdown: { inputTokens: 4, outputTokens: 2698, cachedReadTokens: 38718, cachedWriteTokens: 18932 } },
      { type: "acpx.result", summary: "completed", stopReason: "end_turn", message: null },
    ];
    const stdout = "[paperclip] Using fallback workspace for this run.\n" + events.map((e) => JSON.stringify(e)).join("\n") + "\n";
    const records = [
      { ts: "t1", stream: "stdout", chunk: stdout.slice(0, 90), seq: 1 },
      { ts: "t2", stream: "stderr", chunk: "[paperclip] Adapter execution timeout: none\n", seq: 2 },
      { ts: "t3", stream: "stdout", chunk: stdout.slice(90), seq: 3 },
    ];
    const log = records.map((r) => JSON.stringify(r)).join("\n") + "\n";

    const trace = traceFromRunLog(log, { status: "succeeded", error: null }, "run-acpx");

    expect(trace).toMatchObject({ tier: "heartbeat", runRef: "run-acpx", exit: { ok: true } });
    expect(trace.finalText).toBe("**Veredito: NO-GO**\n\n```yaml\nverdict: NO-GO\nconfidence:\n  percent: 35\n```");
    expect(trace.assistantText).toBe(`Lendo a skill.\n${trace.finalText}`);
    expect(trace.toolCalls).toEqual([{ name: "Terminal", input: JSON.stringify({ command: `cat "${skillPath}"` }) }]);
    expect(trace.skillsUsed).toEqual(["verdict-with-confidence"]);
    expect(trace.usage).toEqual({ inputTokens: 4 + 38718 + 18932, outputTokens: 2698, costUsd: 0.2205996 });
  });

  it("reports an ACPX run that did not complete as an error, not behavior", () => {
    const stdout = [
      { type: "acpx.text_delta", text: "partial", channel: "output", tag: "agent_message_chunk" },
      { type: "acpx.result", summary: "failed", stopReason: "refusal", message: null },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n";
    const log = JSON.stringify({ ts: "t", stream: "stdout", chunk: stdout, seq: 1 }) + "\n";
    expect(traceFromRunLog(log, { status: "succeeded", error: null }, "r").exit).toEqual({ ok: false, error: "failed (refusal)" });
  });

  it("reads the whole run log through ctx.runs.readLog, following nextOffset", async () => {
    const line = (chunk: string, seq: number) => `${JSON.stringify({ ts: "t", stream: "stdout", chunk, seq })}\n`;
    const pages = [
      { content: line('{"type":"result","subtype":"success","is_error":false,', 1), nextOffset: 100 },
      { content: line('"result":"Done.","usage":{"input_tokens":1,"output_tokens":1}}\n', 2) },
    ];
    const offsets: number[] = [];
    const runs = { readLog: async (_runId: string, _companyId: string, opts?: { offset?: number }) => {
      offsets.push(opts?.offset ?? 0);
      return pages[offsets.length - 1]!;
    } };
    const content = await readWholeRunLog(runs, "run-1", COMPANY);
    expect(offsets).toEqual([0, 100]);
    expect(traceFromRunLog(content, { status: "succeeded", error: null }, "run-1").finalText).toBe("Done.");
  });

  it("marks failed runs as errors, not behavior", () => {
    expect(traceFromRunEvents([], { status: "failed", error: "adapter crashed" }, "r").exit).toEqual({ ok: false, error: "adapter crashed" });
  });
});
