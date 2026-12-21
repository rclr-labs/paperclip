import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  activityLog,
  agentConfigRevisions,
  agentInstructionHeads,
  agentInstructionRevisions,
  agents,
  approvals,
  budgetPolicies,
  companies,
  companyMemberships,
  companySkills,
  connectionGrants,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  principalPermissionGrants,
  toolApplications,
  toolConnectionInstalls,
  toolConnections,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import { agentService } from "../services/agents.js";
import { dashboardService } from "../services/dashboard.js";
import { persistActivity } from "../services/activity-log.js";
import { agentInstructionsService } from "../services/agent-instructions.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { REDACTED_EVENT_VALUE } from "../redaction.js";
import { getRunLogStore } from "../services/run-log-store.js";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres plugin run-events/agent-clone tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

function createEventBusStub() {
  return {
    forPlugin() {
      return { emit: async () => {}, subscribe: () => {} };
    },
  } as any;
}

function issuePrefix(id: string) {
  return `T${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
}

const PLUGIN_ID = "plugin-record-id";
const PLUGIN_KEY = "paperclip.agent-evals";

describeEmbeddedPostgres("plugin runs.listEvents and agents.clone", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let tempHome = "";
  const previousEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-run-events-clone-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  beforeEach(async () => {
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-plugin-clone-home-"));
    for (const key of ["PAPERCLIP_HOME", "PAPERCLIP_INSTANCE_ID", "PAPERCLIP_ISSUE_PRIVACY_MODE"]) {
      previousEnv[key] = process.env[key];
    }
    process.env.PAPERCLIP_HOME = tempHome;
    process.env.PAPERCLIP_INSTANCE_ID = "test";
  });

  afterEach(async () => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await db.delete(heartbeatRunEvents);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(approvals);
    await db.delete(budgetPolicies);
    await db.delete(principalPermissionGrants);
    await db.delete(agentConfigRevisions);
    await db.delete(agentInstructionHeads);
    await db.delete(agentInstructionRevisions);
    await db.delete(companySkills);
    await db.delete(companyMemberships);
    await db.delete(agents);
    await db.delete(connectionGrants);
    await db.delete(toolConnectionInstalls);
    await db.delete(toolConnections);
    await db.delete(toolApplications);
    await db.delete(companies);
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany(options: { requireApproval?: boolean } = {}) {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `Company ${companyId.slice(0, 4)}`,
      issuePrefix: issuePrefix(companyId),
      requireBoardApprovalForNewAgents: options.requireApproval ?? false,
    });
    return companyId;
  }

  async function seedAgent(companyId: string, overrides: Partial<typeof agents.$inferInsert> = {}) {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Engineer",
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: { command: "true" },
      runtimeConfig: {},
      permissions: {},
      ...overrides,
    });
    return agentId;
  }

  async function seedAgentWithInstructions(companyId: string, overrides: Partial<typeof agents.$inferInsert> = {}) {
    const agentId = await seedAgent(companyId, overrides);
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    const materialized = await agentInstructionsService(db).materializeManagedBundle(
      agent!,
      { "AGENTS.md": "# Source instructions\nAlways write tests first.\n", "TOOLS.md": "Use the shell.\n" },
      { entryFile: "AGENTS.md", replaceExisting: false },
    );
    await db.update(agents).set({ adapterConfig: materialized.adapterConfig }).where(eq(agents.id, agentId));
    return agentId;
  }

  function hostServices() {
    return buildHostServices(db, PLUGIN_ID, PLUGIN_KEY, createEventBusStub());
  }

  async function readInstructions(agentId: string) {
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    return agentInstructionsService(db).exportFiles(agent!);
  }

  // ---------------------------------------------------------------------------
  // runs.listEvents
  // ---------------------------------------------------------------------------

  async function seedRun(companyId: string, agentId: string, options: { issueId?: string } = {}) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "succeeded",
      invocationSource: "assignment",
      ...(options.issueId ? { issueId: options.issueId, scopeKind: "issue" as const } : {}),
      contextSnapshot: options.issueId ? { issueId: options.issueId } : {},
    });
    await db.insert(heartbeatRunEvents).values([
      { companyId, runId, agentId, seq: 1, eventType: "lifecycle", stream: "system", level: "info", message: "started" },
      {
        companyId, runId, agentId, seq: 2, eventType: "adapter.invoke", stream: "system", level: "info",
        message: "invoking", payload: { apiKey: "sk-live-plugin-should-never-see", model: "claude" },
      },
      { companyId, runId, agentId, seq: 3, eventType: "log", stream: "stdout", level: "info", message: "done" },
    ]);
    return runId;
  }

  it("lists run events in seq order with payloads redacted", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const runId = await seedRun(companyId, agentId);

    const events = await hostServices().runs.listEvents({ runId, companyId });

    expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(events[1]).toMatchObject({ eventType: "adapter.invoke", stream: "system", level: "info", message: "invoking" });
    expect(events[1]?.payload).toMatchObject({ apiKey: REDACTED_EVENT_VALUE, model: "claude" });
    expect(JSON.stringify(events)).not.toContain("sk-live-plugin-should-never-see");
  });

  it("pages run events with afterSeq and limit", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const runId = await seedRun(companyId, agentId);

    const page = await hostServices().runs.listEvents({ runId, companyId, afterSeq: 1, limit: 1 });
    expect(page.map((event) => event.seq)).toEqual([2]);
  });

  it("returns no events for a run outside the requested company", async () => {
    const companyA = await seedCompany();
    const companyB = await seedCompany();
    const agentB = await seedAgent(companyB);
    const runB = await seedRun(companyB, agentB);

    await expect(hostServices().runs.listEvents({ runId: runB, companyId: companyA })).resolves.toEqual([]);
  });

  it("returns no events for a run bound to a private issue when privacy is enforced", async () => {
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const privateIssueId = randomUUID();
    const openIssueId = randomUUID();
    await db.insert(issues).values([
      { id: privateIssueId, companyId, title: "Confidential", status: "todo", priority: "medium", visibility: "private" },
      { id: openIssueId, companyId, title: "Public", status: "todo", priority: "medium", visibility: "open" },
    ]);
    const privateRun = await seedRun(companyId, agentId, { issueId: privateIssueId });
    const openRun = await seedRun(companyId, agentId, { issueId: openIssueId });

    await expect(hostServices().runs.listEvents({ runId: privateRun, companyId })).resolves.toEqual([]);
    await expect(hostServices().runs.listEvents({ runId: openRun, companyId })).resolves.toHaveLength(3);
  });

  // ---------------------------------------------------------------------------
  // runs.readLog: adapter stdout lives in the run log, not in run events
  // ---------------------------------------------------------------------------

  async function seedRunLog(companyId: string, runId: string, agentId: string, chunks: Array<{ stream: "stdout" | "stderr"; chunk: string }>) {
    const store = getRunLogStore();
    const handle = await store.begin({ companyId, agentId, runId, newRun: true });
    let seq = 0;
    for (const entry of chunks) {
      seq += 1;
      await store.append(handle, { ...entry, ts: new Date().toISOString(), seq });
    }
    const finalized = await store.finalize(handle);
    await db.update(heartbeatRuns)
      .set({ logStore: handle.store, logRef: handle.logRef, logBytes: finalized.bytes ?? null })
      .where(eq(heartbeatRuns.id, runId));
  }

  function stdoutOf(content: string) {
    return content.split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { stream: string; chunk: string })
      .filter((record) => record.stream === "stdout")
      .map((record) => record.chunk)
      .join("");
  }

  it("reads the run log a plugin needs to rebuild adapter stdout, with registered run secrets redacted", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const runId = await seedRun(companyId, agentId);
    const secret = "ghp_pluginMustNeverSeeThisToken123";
    await createRunSecretRedactionRegistry(db).register(companyId, runId, secret);
    await seedRunLog(companyId, runId, agentId, [
      { stream: "stdout", chunk: '{"type":"assistant","message":{"content":[{"type":"text","text":"token ' },
      { stream: "stderr", chunk: "[paperclip] warning\n" },
      { stream: "stdout", chunk: `${secret}"}]}}\n{"type":"result","subtype":"success","result":"ok"}\n` },
    ]);

    const page = await hostServices().runs.readLog({ runId, companyId });

    expect(page.nextOffset).toBeUndefined();
    expect(page.content).not.toContain(secret);
    const stdout = stdoutOf(page.content);
    expect(stdout).toContain('{"type":"result","subtype":"success","result":"ok"}');
    expect(stdout.startsWith('{"type":"assistant"')).toBe(true);
  });

  it("pages the run log with offset and limitBytes", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const runId = await seedRun(companyId, agentId);
    await seedRunLog(companyId, runId, agentId, Array.from({ length: 20 }, (_, i) => ({ stream: "stdout" as const, chunk: `line-${i}\n` })));

    let content = "";
    let offset = 0;
    let pages = 0;
    for (;;) {
      const page = await hostServices().runs.readLog({ runId, companyId, offset, limitBytes: 300 });
      content += page.content;
      pages += 1;
      if (page.nextOffset === undefined) break;
      offset = page.nextOffset;
    }
    expect(pages).toBeGreaterThan(1);
    expect(stdoutOf(content)).toBe(Array.from({ length: 20 }, (_, i) => `line-${i}\n`).join(""));
  });

  it("returns an empty log for another company's run and for a private issue's run", async () => {
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
    const companyA = await seedCompany();
    const companyB = await seedCompany();
    const agentB = await seedAgent(companyB);
    const runB = await seedRun(companyB, agentB);
    await seedRunLog(companyB, runB, agentB, [{ stream: "stdout", chunk: "secret work\n" }]);
    await expect(hostServices().runs.readLog({ runId: runB, companyId: companyA })).resolves.toEqual({ content: "" });

    const privateIssueId = randomUUID();
    await db.insert(issues).values({ id: privateIssueId, companyId: companyB, title: "Confidential", status: "todo", priority: "medium", visibility: "private" });
    const privateRun = await seedRun(companyB, agentB, { issueId: privateIssueId });
    await seedRunLog(companyB, privateRun, agentB, [{ stream: "stdout", chunk: "private\n" }]);
    await expect(hostServices().runs.readLog({ runId: privateRun, companyId: companyB })).resolves.toEqual({ content: "" });
  });

  // ---------------------------------------------------------------------------
  // agents.clone
  // ---------------------------------------------------------------------------

  it("clones an agent in the same company with its config, instructions, provenance, and activity log", async () => {
    const companyId = await seedCompany();
    const sourceId = await seedAgentWithInstructions(companyId, {
      name: "Reviewer",
      title: "Code reviewer",
      capabilities: "Reviews pull requests.",
      adapterConfig: { command: "pnpm review", env: { MODE: { type: "plain", value: "strict" } } },
      runtimeConfig: { heartbeat: { enabled: false } },
    });

    const result = await hostServices().agents.clone({
      agentId: sourceId,
      sourceCompanyId: companyId,
      targetCompanyId: companyId,
      name: "Reviewer (eval)",
    });

    expect(result.requiresApproval).toBe(false);
    expect(result.approvalId).toBeNull();
    expect(result.droppedConfig).toEqual([]);
    const clone = result.agent;
    expect(clone.id).not.toBe(sourceId);
    expect(clone).toMatchObject({
      companyId,
      name: "Reviewer (eval)",
      role: "engineer",
      title: "Code reviewer",
      capabilities: "Reviews pull requests.",
      adapterType: "process",
      // New hires start paused while the lifecycle driver prepares them.
      status: "paused",
    });
    expect(clone.adapterConfig).toMatchObject({ command: "pnpm review", env: { MODE: { type: "plain", value: "strict" } } });
    expect(clone.runtimeConfig).toMatchObject({ heartbeat: { enabled: false } });
    expect(clone.metadata).toMatchObject({ clonedFrom: { agentId: sourceId, companyId, pluginKey: PLUGIN_KEY } });

    const cloned = await readInstructions(clone.id);
    expect(cloned.entryFile).toBe("AGENTS.md");
    expect(cloned.files["AGENTS.md"]).toContain("Always write tests first.");
    expect(cloned.files["TOOLS.md"]).toBe("Use the shell.\n");
    // The clone owns its own bundle; it never points at the source's directory.
    expect(String(clone.adapterConfig.instructionsRootPath)).toContain(clone.id);
    expect(String(clone.adapterConfig.instructionsRootPath)).not.toContain(sourceId);

    const activity = await db.select().from(activityLog)
      .where(and(eq(activityLog.entityId, clone.id), eq(activityLog.action, "plugin.agent.cloned")));
    expect(activity).toHaveLength(1);
    expect(activity[0]).toMatchObject({ companyId, actorType: "plugin", actorId: PLUGIN_ID, entityType: "agent" });
    expect(activity[0]?.details).toMatchObject({
      sourceAgentId: sourceId,
      sourceCompanyId: companyId,
      instructionsOverridden: false,
      sourcePluginKey: PLUGIN_KEY,
    });
  });

  it("replaces only the entry file with an entry-file instructions override", async () => {
    const companyId = await seedCompany();
    const sourceId = await seedAgentWithInstructions(companyId);

    const result = await hostServices().agents.clone({
      agentId: sourceId,
      sourceCompanyId: companyId,
      targetCompanyId: companyId,
      instructionsOverride: { entryFile: "AGENTS.md", content: "# Ablated\n" },
    });

    const cloned = await readInstructions(result.agent.id);
    expect(cloned.files["AGENTS.md"]).toBe("# Ablated\n");
    expect(cloned.files["TOOLS.md"]).toBe("Use the shell.\n");
    const source = await readInstructions(sourceId);
    expect(source.files["AGENTS.md"]).toContain("Always write tests first.");
    const [activity] = await db.select().from(activityLog)
      .where(and(eq(activityLog.entityId, result.agent.id), eq(activityLog.action, "plugin.agent.cloned")));
    expect(activity?.details).toMatchObject({ instructionsOverridden: true });
  });

  it("replaces the whole bundle with a files instructions override", async () => {
    const companyId = await seedCompany();
    const sourceId = await seedAgentWithInstructions(companyId);

    const result = await hostServices().agents.clone({
      agentId: sourceId,
      sourceCompanyId: companyId,
      targetCompanyId: companyId,
      instructionsOverride: { files: { "AGENTS.md": "# Only this\n" } },
    });

    const cloned = await readInstructions(result.agent.id);
    expect(cloned.files).toEqual({ "AGENTS.md": "# Only this\n" });
  });

  it("refuses a source agent outside the declared source company and creates nothing", async () => {
    const companyA = await seedCompany();
    const companyB = await seedCompany();
    const agentB = await seedAgent(companyB);

    await expect(hostServices().agents.clone({
      agentId: agentB,
      sourceCompanyId: companyA,
      targetCompanyId: companyA,
    })).rejects.toThrow(/Agent not found/);
    const rows = await db.select({ id: agents.id }).from(agents);
    expect(rows).toHaveLength(1);
    expect(await db.select().from(activityLog)).toHaveLength(0);
  });

  it("removes the skills an eval ablates, matching a skill by its key or by its slug", async () => {
    const companyId = await seedCompany();
    const keep = `company/${companyId}/style-guide`;
    const ablated = `company/${companyId}/release-checklist`;
    const sourceId = await seedAgentWithInstructions(companyId, {
      adapterConfig: { command: "true", paperclipSkillSync: { desiredSkills: [ablated, keep] } },
    });

    const result = await hostServices().agents.clone({
      agentId: sourceId,
      sourceCompanyId: companyId,
      targetCompanyId: companyId,
      removeSkills: ["release-checklist"],
    });

    expect(result.agent.adapterConfig.paperclipSkillSync).toMatchObject({ desiredSkills: [keep] });
    expect(result.droppedConfig).toContain(`adapterConfig.paperclipSkillSync.desiredSkills:${ablated}`);
    const [source] = await db.select().from(agents).where(eq(agents.id, sourceId));
    expect((source!.adapterConfig as Record<string, any>).paperclipSkillSync.desiredSkills).toEqual([ablated, keep]);
  });

  it("hires an ablated eval twin that has no instructions and lacks the ablated skill, leaving the source intact", async () => {
    const companyId = await seedCompany();
    const keep = `company/${companyId}/style-guide`;
    const ablated = `company/${companyId}/release-checklist`;
    const sourceId = await seedAgentWithInstructions(companyId, {
      adapterConfig: { command: "true", paperclipSkillSync: { desiredSkills: [ablated, keep] } },
    });

    // Exactly what the agent-evals plugin sends for `ablate: [instructions, skill:release-checklist]`.
    const result = await hostServices().agents.clone({
      agentId: sourceId,
      sourceCompanyId: companyId,
      targetCompanyId: companyId,
      name: "eval twin",
      instructionsOverride: { files: { "AGENTS.md": "" }, entryFile: "AGENTS.md" },
      removeSkills: ["release-checklist"],
    });

    const twin = await readInstructions(result.agent.id);
    expect(twin.files).toEqual({ "AGENTS.md": "" });
    const [twinRow] = await db.select().from(agents).where(eq(agents.id, result.agent.id));
    expect((twinRow!.adapterConfig as Record<string, any>).paperclipSkillSync.desiredSkills).toEqual([keep]);
    expect(twinRow!.permissions).toMatchObject({ canCreateAgents: false });

    const source = await readInstructions(sourceId);
    expect(source.files["AGENTS.md"]).toContain("Always write tests first.");
    expect(Object.keys(source.files).sort()).toEqual(["AGENTS.md", "TOOLS.md"]);
  });

  it("refuses to remove a skill the agent does not have, so a typo cannot pass as an ablation", async () => {
    const companyId = await seedCompany();
    const sourceId = await seedAgent(companyId, { adapterConfig: { command: "true", paperclipSkillSync: { desiredSkills: [`company/${companyId}/release-checklist`] } } });
    await expect(hostServices().agents.clone({
      agentId: sourceId, sourceCompanyId: companyId, targetCompanyId: companyId, removeSkills: ["release-checklis"],
    })).rejects.toThrow(/release-checklis/);
    const rows = await db.select().from(agents).where(eq(agents.companyId, companyId));
    expect(rows).toHaveLength(1);
  });

  it("drops company-bound config on a cross-company clone and audits both companies", async () => {
    const source = await seedCompany();
    const target = await seedCompany();
    await db.insert(companySkills).values([
      { companyId: source, key: "shared-skill", slug: "shared-skill", name: "Shared", markdown: "# Shared" },
      { companyId: source, key: "source-only", slug: "source-only", name: "Source only", markdown: "# Source" },
      { companyId: target, key: "shared-skill", slug: "shared-skill", name: "Shared", markdown: "# Shared" },
    ] as never);
    const sourceId = await seedAgentWithInstructions(source, {
      adapterConfig: {
        command: "pnpm review",
        cwd: "/srv/source-company/repo",
        env: { TOKEN: { type: "secret_ref", secretId: randomUUID() } },
        paperclipSkillSync: { desiredSkills: ["shared-skill", "source-only"] },
      },
      runtimeConfig: { heartbeat: { enabled: false } },
    });

    const result = await hostServices().agents.clone({
      agentId: sourceId,
      sourceCompanyId: source,
      targetCompanyId: target,
    });

    expect(result.agent.companyId).toBe(target);
    expect(result.agent.adapterConfig).toMatchObject({ command: "pnpm review" });
    expect(result.agent.adapterConfig.env).toBeUndefined();
    expect(result.agent.adapterConfig.cwd).toBeUndefined();
    expect(result.agent.adapterConfig.paperclipSkillSync).toMatchObject({ desiredSkills: ["shared-skill"] });
    expect(result.droppedConfig).toEqual(expect.arrayContaining([
      "adapterConfig.env",
      "adapterConfig.cwd",
      "adapterConfig.paperclipSkillSync.desiredSkills:source-only",
    ]));
    const cloned = await readInstructions(result.agent.id);
    expect(cloned.files["AGENTS.md"]).toContain("Always write tests first.");

    const targetActivity = await db.select().from(activityLog)
      .where(and(eq(activityLog.companyId, target), eq(activityLog.action, "plugin.agent.cloned")));
    expect(targetActivity).toHaveLength(1);
    const sourceActivity = await db.select().from(activityLog)
      .where(and(eq(activityLog.companyId, source), eq(activityLog.action, "plugin.agent.cloned_out")));
    expect(sourceActivity).toHaveLength(1);
    expect(sourceActivity[0]).toMatchObject({ entityType: "agent", entityId: sourceId });
    expect(sourceActivity[0]?.details).toMatchObject({ cloneAgentId: result.agent.id, targetCompanyId: target });
  });

  it("creates a pending hire approval when the target company requires board approval", async () => {
    const companyId = await seedCompany({ requireApproval: true });
    const sourceId = await seedAgent(companyId, { budgetMonthlyCents: 500 });

    const result = await hostServices().agents.clone({
      agentId: sourceId,
      sourceCompanyId: companyId,
      targetCompanyId: companyId,
    });

    expect(result.requiresApproval).toBe(true);
    expect(result.agent.status).toBe("pending_approval");
    const [approval] = await db.select().from(approvals).where(eq(approvals.id, result.approvalId!));
    expect(approval).toMatchObject({ type: "hire_agent", status: "pending", companyId });
    expect(approval?.payload).toMatchObject({ agentId: result.agent.id, budgetMonthlyCents: 500, sourcePluginKey: PLUGIN_KEY });
    // The approval path owns the budget policy; none is created before approval.
    expect(await db.select().from(budgetPolicies)).toHaveLength(0);
  });

  it("carries the monthly budget as a hard-stop policy on direct creation", async () => {
    const companyId = await seedCompany();
    const sourceId = await seedAgent(companyId, { budgetMonthlyCents: 1234 });

    const result = await hostServices().agents.clone({
      agentId: sourceId,
      sourceCompanyId: companyId,
      targetCompanyId: companyId,
    });

    expect(result.agent.budgetMonthlyCents).toBe(1234);
    const policies = await db.select().from(budgetPolicies).where(eq(budgetPolicies.scopeId, result.agent.id));
    expect(policies).toHaveLength(1);
    expect(policies[0]).toMatchObject({ companyId, scopeType: "agent", amount: 1234 });
  });

  it("does not copy elevated role or permissions", async () => {
    const companyId = await seedCompany();
    const sourceId = await seedAgent(companyId, { role: "ceo", permissions: { canCreateAgents: true } });

    const result = await hostServices().agents.clone({
      agentId: sourceId,
      sourceCompanyId: companyId,
      targetCompanyId: companyId,
    });

    expect(result.agent.role).toBe("general");
    expect((result.agent.permissions as Record<string, unknown>)?.canCreateAgents).not.toBe(true);
  });
  // The lifecycle verifies a clone's execution config as its responsible user.
  // Without one it falls back to the company default responsible user, who may
  // not be in the shared AI connection's audience: verification then fails
  // forever (HUB eval twins, 36k retries). A plugin names the board user who
  // asked for the clone, under the same bar as any plugin actorUserId.
  it("hires the clone on behalf of the board user the plugin names", async () => {
    const companyId = await seedCompany();
    const userId = `user-${randomUUID()}`;
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner" });
    const sourceId = await seedAgent(companyId);

    const result = await hostServices().agents.clone({
      agentId: sourceId,
      sourceCompanyId: companyId,
      targetCompanyId: companyId,
      responsibleUserId: userId,
    });

    const [clone] = await db.select().from(agents).where(eq(agents.id, result.agent.id));
    expect(clone?.lifecycleOperation?.responsibleUserId).toBe(userId);
  });

  it("refuses a responsible user who is not an active member and creates nothing", async () => {
    const companyId = await seedCompany();
    const sourceId = await seedAgent(companyId);

    await expect(hostServices().agents.clone({
      agentId: sourceId,
      sourceCompanyId: companyId,
      targetCompanyId: companyId,
      responsibleUserId: "user-outsider",
    })).rejects.toThrow(/not an active human member/);
    expect(await db.select().from(agents).where(eq(agents.companyId, companyId))).toHaveLength(1);
  });
  // Eval agents (ablated twins, the Eval Judge) live in the agent's own company
  // but must not read as part of the team (#13).
  it("marks an eval clone, keeps it off the org chart and the dashboard agent counts, and gives it no budget of its own", async () => {
    const companyId = await seedCompany();
    const sourceId = await seedAgent(companyId, { budgetMonthlyCents: 5_000 });

    const result = await hostServices().agents.clone({
      agentId: sourceId,
      sourceCompanyId: companyId,
      targetCompanyId: companyId,
      purpose: "eval",
    });

    expect(result.agent.metadata).toMatchObject({ paperclipEval: { pluginKey: PLUGIN_KEY } });
    expect(result.agent.budgetMonthlyCents).toBe(0);
    expect(await db.select().from(budgetPolicies).where(eq(budgetPolicies.scopeId, result.agent.id))).toHaveLength(0);

    const org = await agentService(db).orgForCompany(companyId);
    expect(org.map((node) => node.id)).toEqual([sourceId]);

    const summary = await dashboardService(db).summary(companyId);
    const total = Object.values(summary.agents as Record<string, number>).reduce((a, b) => a + b, 0);
    expect(total).toBe(1);
  });
  async function seedAiConnection(companyId: string, owner: string | null) {
    const applicationId = randomUUID(), connectionId = randomUUID(), grantId = randomUUID();
    await db.insert(toolApplications).values({ id: applicationId, companyId, name: applicationId, type: "custom" });
    await db.insert(toolConnections).values({ id: connectionId, companyId, applicationId, name: owner ? `${owner}'s subscription` : "Team subscription", uid: connectionId,
      connectionPurpose: "ai", transport: "runtime_auth", status: "active", healthStatus: "ok", enabled: true, config: { ai: { provider: "anthropic", method: "subscription" } } });
    await db.insert(connectionGrants).values({ id: grantId, companyId, connectionId, kind: owner ? "user" : "organization", subjectUserId: owner });
    return { connectionId, grantId };
  }

  // A delegated binding is one person's own subscription. The host never lets a
  // hire inherit one; an eval copy runs for whoever queued the eval, who usually
  // cannot use it ("This credential is not shared with the responsible user").
  it("puts an eval clone of an agent on someone's personal subscription onto the team's shared subscription", async () => {
    const companyId = await seedCompany();
    const userId = `user-${randomUUID()}`;
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner" });
    const personal = await seedAiConnection(companyId, `user-${randomUUID()}`);
    const team = await seedAiConnection(companyId, null);
    const delegated = { provider: "anthropic", method: "subscription", mode: "delegated", ...personal };
    const sourceId = await seedAgent(companyId, { runtimeConfig: { aiConnection: delegated } });

    const result = await hostServices().agents.clone({
      agentId: sourceId, sourceCompanyId: companyId, targetCompanyId: companyId, responsibleUserId: userId, purpose: "eval",
    });

    const [clone] = await db.select().from(agents).where(eq(agents.id, result.agent.id));
    expect((clone?.runtimeConfig as Record<string, unknown>).aiConnection).toEqual({ provider: "anthropic", method: "subscription", mode: "shared", ...team });
    const [source] = await db.select().from(agents).where(eq(agents.id, sourceId));
    expect((source?.runtimeConfig as Record<string, unknown>).aiConnection).toEqual(delegated);
  });

  it("falls back to the requester's own subscription when the team shares none with them", async () => {
    const companyId = await seedCompany();
    const userId = `user-${randomUUID()}`;
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner" });
    const personal = await seedAiConnection(companyId, `user-${randomUUID()}`);
    const sourceId = await seedAgent(companyId, { runtimeConfig: { aiConnection: { provider: "anthropic", method: "subscription", mode: "delegated", ...personal } } });

    const result = await hostServices().agents.clone({
      agentId: sourceId, sourceCompanyId: companyId, targetCompanyId: companyId, responsibleUserId: userId, purpose: "eval",
    });

    const [clone] = await db.select().from(agents).where(eq(agents.id, result.agent.id));
    expect((clone?.runtimeConfig as Record<string, unknown>).aiConnection).toEqual({ provider: "anthropic", method: "subscription", mode: "responsible_user" });
  });

  // Without an install row the host refuses the copy's own connection ("This
  // connection is not permitted for this agent"): its hire check then fails
  // every minute forever and the copy never runs.
  it.each(["shared", "delegated"] as const)("lets the eval clone of an agent on a %s subscription use its connection", async (mode) => {
    const companyId = await seedCompany();
    const userId = `user-${randomUUID()}`;
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner" });
    const team = await seedAiConnection(companyId, null);
    const bound = mode === "shared" ? team : await seedAiConnection(companyId, `user-${randomUUID()}`);
    const sourceId = await seedAgent(companyId, { adapterType: "claude_local", adapterConfig: {},
      runtimeConfig: { aiConnection: { provider: "anthropic", method: "subscription", mode, ...bound } } });
    await db.insert(toolConnectionInstalls).values({ companyId, connectionId: team.connectionId, targetType: "agent", targetId: sourceId });

    const result = await hostServices().agents.clone({
      agentId: sourceId, sourceCompanyId: companyId, targetCompanyId: companyId, responsibleUserId: userId, purpose: "eval",
    });

    const [clone] = await db.select().from(agents).where(eq(agents.id, result.agent.id));
    const binding = (clone!.runtimeConfig as { aiConnection: never }).aiConnection;
    await expect(aiConnectionService(db).select({ companyId, userId, agentId: clone!.id, adapterType: "claude_local", binding })).resolves.toMatchObject({ connection: { id: team.connectionId } });
  });

  it("gives the eval clone no connection its source agent is not permitted to use", async () => {
    const companyId = await seedCompany();
    const userId = `user-${randomUUID()}`;
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner" });
    const team = await seedAiConnection(companyId, null);
    const sourceId = await seedAgent(companyId, { adapterType: "claude_local", adapterConfig: {},
      runtimeConfig: { aiConnection: { provider: "anthropic", method: "subscription", mode: "shared", ...team } } });

    await hostServices().agents.clone({
      agentId: sourceId, sourceCompanyId: companyId, targetCompanyId: companyId, responsibleUserId: userId, purpose: "eval",
    });

    expect(await db.select().from(toolConnectionInstalls).where(eq(toolConnectionInstalls.companyId, companyId))).toEqual([]);
  });

  // The eval gate (#14) reacts to an agent's instruction or skill change. Those
  // edits log their own actions; plugins only see them as agent.updated.
  it("forwards instruction and skill edits to plugins as agent.updated, naming the source action", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    for (const action of ["agent.instructions_file_updated", "agent.instructions_bundle_updated", "agent.instructions_file_deleted", "agent.skills_synced"]) {
      const { publication } = await persistActivity(db, {
        companyId, actorType: "user", actorId: "user-1", action, entityType: "agent", entityId: agentId, details: { path: "AGENTS.md" },
      });
      expect(publication.pluginEvent).toMatchObject({
        eventType: "agent.updated", entityId: agentId, actorType: "user",
        payload: { sourceAction: action, path: "AGENTS.md" },
      });
    }
  });
});
