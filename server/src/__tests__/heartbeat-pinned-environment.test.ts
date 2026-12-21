import { randomUUID } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  environmentLeases,
  environments,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { instanceSettingsService } from "../services/instance-settings.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres heartbeat pinned environment tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

async function waitForRunToFinish(
  heartbeat: ReturnType<typeof heartbeatService>,
  runId: string,
  timeoutMs = 5_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await heartbeat.getRun(runId);
    if (run && !["queued", "running"].includes(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return await heartbeat.getRun(runId);
}

async function waitForRunLeasesToRelease(
  db: ReturnType<typeof createDb>,
  runId: string,
  timeoutMs = 5_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const leases = await db
      .select()
      .from(environmentLeases)
      .where(eq(environmentLeases.heartbeatRunId, runId));
    if (leases.length > 0 && leases.every((lease) => lease.status !== "active")) return leases;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return await db
    .select()
    .from(environmentLeases)
    .where(eq(environmentLeases.heartbeatRunId, runId));
}

describeEmbeddedPostgres("heartbeat company pinned environment", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let previousAgentJwtSecret: string | undefined;

  beforeAll(async () => {
    previousAgentJwtSecret = process.env.PAPERCLIP_AGENT_JWT_SECRET;
    process.env.PAPERCLIP_AGENT_JWT_SECRET = "heartbeat-pinned-environment-test-secret";
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-pinned-environment-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 20_000);

  afterEach(async () => {
    await heartbeat.drainActiveRunExecutions();
    await db.execute(sql.raw(`
      TRUNCATE TABLE
        "environment_leases",
        "environments",
        "activity_log",
        "heartbeat_run_events",
        "heartbeat_runs",
        "agent_wakeup_requests",
        "agent_runtime_state",
        "company_skills",
        "agents",
        "companies",
        "instance_settings"
      RESTART IDENTITY CASCADE
    `));
  });

  afterAll(async () => {
    await heartbeat.drainActiveRunExecutions();
    await tempDb?.cleanup();
    if (previousAgentJwtSecret === undefined) {
      delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
    } else {
      process.env.PAPERCLIP_AGENT_JWT_SECRET = previousAgentJwtSecret;
    }
  });

  async function seed(input: {
    agentDefault: "unreachable_ssh" | null;
    pin: "local" | "archived_ssh" | null;
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const [unreachable] = await db.insert(environments).values({
      name: `Unreachable SSH ${companyId}`,
      driver: "ssh",
      status: "active",
      config: { host: "pinned-test.invalid", port: 1, username: "test", remoteWorkspacePath: "/tmp/pinned-test" },
    }).returning();
    const [archived] = await db.insert(environments).values({
      name: `Archived SSH ${companyId}`,
      driver: "ssh",
      status: "archived",
      config: { host: "pinned-archived.invalid", port: 1, username: "test", remoteWorkspacePath: "/tmp/pinned-test" },
    }).returning();
    const [local] = await db.insert(environments).values({
      name: "Local",
      driver: "local",
      status: "active",
      config: {},
    }).onConflictDoNothing().returning();
    const localId = local?.id ?? (await db.select().from(environments).where(eq(environments.driver, "local")))[0]!.id;

    await db.insert(companies).values({
      id: companyId,
      name: "Pinned",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
      requiredEnvironmentId: input.pin === "local" ? localId : input.pin === "archived_ssh" ? archived!.id : null,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "ProcessAgent",
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: { command: process.execPath, args: ["-e", "process.exit(0)"] },
      runtimeConfig: {},
      permissions: {},
      defaultEnvironmentId: input.agentDefault === "unreachable_ssh" ? unreachable!.id : null,
    });
    return { companyId, agentId, localId, unreachableId: unreachable!.id, archivedId: archived!.id };
  }

  async function leasesFor(runId: string) {
    return db.select().from(environmentLeases).where(eq(environmentLeases.heartbeatRunId, runId));
  }

  it("control: without a pin, an agent defaulting to an unreachable SSH environment fails", async () => {
    const { agentId, localId } = await seed({ agentDefault: "unreachable_ssh", pin: null });
    const queued = await heartbeat.invoke(agentId, "on_demand", {}, "manual");
    const finished = await waitForRunToFinish(heartbeat, queued!.id, 15_000);
    expect(finished?.status).toBe("failed");
    const leases = await leasesFor(queued!.id);
    expect(leases.some((lease) => lease.environmentId === localId)).toBe(false);
  }, 30_000);

  it("runs a pinned company on its pinned environment, overriding the agent default", async () => {
    const { agentId, localId } = await seed({ agentDefault: "unreachable_ssh", pin: "local" });
    const queued = await heartbeat.invoke(agentId, "on_demand", {}, "manual");
    const finished = await waitForRunToFinish(heartbeat, queued!.id, 15_000);
    expect(finished?.status).toBe("succeeded");
    const leases = await waitForRunLeasesToRelease(db, queued!.id);
    expect(leases).toHaveLength(1);
    expect(leases[0]?.environmentId).toBe(localId);
  }, 30_000);

  it("fails the run when the pinned environment is archived, never falling back to local", async () => {
    const { agentId, localId } = await seed({ agentDefault: null, pin: "archived_ssh" });
    const queued = await heartbeat.invoke(agentId, "on_demand", {}, "manual");
    const finished = await waitForRunToFinish(heartbeat, queued!.id, 15_000);
    expect(finished?.status).toBe("failed");
    expect(String(finished?.error ?? "")).toMatch(/pinned/i);
    const leases = await leasesFor(queued!.id);
    expect(leases.some((lease) => lease.environmentId === localId)).toBe(false);
  }, 30_000);

  it("overrides the instance default environment too", async () => {
    const { agentId, localId, unreachableId } = await seed({ agentDefault: null, pin: "local" });
    await instanceSettingsService(db).update({ defaultEnvironmentId: unreachableId });
    const queued = await heartbeat.invoke(agentId, "on_demand", {}, "manual");
    const finished = await waitForRunToFinish(heartbeat, queued!.id, 15_000);
    expect(finished?.status).toBe("succeeded");
    const leases = await waitForRunLeasesToRelease(db, queued!.id);
    expect(leases[0]?.environmentId).toBe(localId);
  }, 30_000);
});
