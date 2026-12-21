import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../../db/src/test-embedded-postgres.js";
import { createRequire } from "node:module";
import { createStore } from "../src/store.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const postgres = createRequire(path.resolve(here, "../../../db/package.json"))("postgres");
const namespace = "plugin_agent_evals_1a9341c5d7";
const support = await getEmbeddedPostgresTestSupport();

/** The admission query on a real Postgres: which scenarios the gate re-runs (#14). */
describe.skipIf(!support.supported)("gate admission", () => {
  let stop: (() => Promise<void>) | undefined;
  let sql: any;
  let store: ReturnType<typeof createStore>;
  const company = randomUUID();

  beforeAll(async () => {
    const db = await startEmbeddedPostgresTestDatabase("agent-evals-gate-");
    sql = postgres(db.connectionString, { onnotice: () => undefined });
    stop = async () => { await sql.end(); await db.cleanup(); };
    await sql.unsafe(`CREATE SCHEMA ${namespace}`);
    const dir = path.resolve(here, "../migrations");
    for (const file of readdirSync(dir).sort()) await sql.unsafe(readFileSync(path.join(dir, file), "utf8"));
    await sql`INSERT INTO companies (id, name, issue_prefix) VALUES (${company}, 'Gate', 'GAT')`;
    store = createStore({
      db: {
        namespace,
        query: async (q: string, params: unknown[] = []) => sql.unsafe(q, params),
        execute: async (q: string, params: unknown[] = []) => ({ rowCount: (await sql.unsafe(q, params)).count }),
      },
    } as never);
  }, 120_000);
  afterAll(async () => { await stop?.(); });

  async function runs(...admissions: string[]): Promise<string> {
    const agent = randomUUID();
    for (const [i, admission] of admissions.entries()) {
      const id = randomUUID();
      await sql.unsafe(
        `INSERT INTO ${namespace}.eval_runs (id, company_id, agent_id, tier, target_company_id, scenario_ids, status, created_at)
         VALUES ($1, $2, $3, 'heartbeat', $2, '["s"]', 'completed', now() + make_interval(mins => $4::int))`, [id, company, agent, i]);
      await sql.unsafe(`INSERT INTO ${namespace}.eval_results (run_id, scenario_id, admission, report, attempts) VALUES ($1, 's', $2, '{}', '[]')`, [id, admission]);
    }
    return agent;
  }

  it.each(["inconclusive", "not_run"])("keeps an admitted scenario when a later run is %s: that run judged nothing", async (later) => {
    expect(await store.gateScenarios(company, await runs("admitted", later))).toEqual(["s"]);
  });

  it.each(["regressed", "decorative"])("drops a scenario a later run judged %s", async (later) => {
    expect(await store.gateScenarios(company, await runs("admitted", later))).toEqual([]);
  });

  it("does not admit a scenario that was only ever inconclusive", async () => {
    expect(await store.gateScenarios(company, await runs("inconclusive"))).toEqual([]);
  });
});
