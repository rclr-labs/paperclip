import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IssueCase } from "@paperclipai/agent-evals-core";
import { FIXTURE_PROJECT, loadBundledIssueCases, loadIssueCaseCatalog } from "../src/issue-cases.js";
import { JACTO_ROLES } from "../src/roles.js";

const run = promisify(execFile);
const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtureSrc = path.join(pluginRoot, "fixtures", "issue-fixture");
const buildScript = path.join(pluginRoot, "scripts", "build-issue-fixture.mjs");

async function sh(command: string, cwd: string): Promise<number> {
  try {
    await run("/bin/sh", ["-c", command], { cwd, timeout: 60_000, maxBuffer: 10 * 1024 * 1024 });
    return 0;
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "number" ? code : 1;
  }
}

const exists = (p: string) => fs.access(p).then(() => true, () => false);

describe("bundled synthetic trap cases (#18)", () => {
  let cases: IssueCase[] = [];
  let tmp = "";
  let repo = "";
  let sha = "";

  beforeAll(async () => {
    cases = (await loadBundledIssueCases()).map((c) => c.issueCase).filter((c) => c.kind === "synthetic");
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "issue-fixture-"));
    repo = path.join(tmp, "repo");
    const { stdout } = await run("node", [buildScript, repo]);
    sha = stdout.trim();
  }, 60_000);

  afterAll(async () => {
    if (tmp) await fs.rm(tmp, { recursive: true, force: true });
  });

  it("covers every Jacto role with at least one synthetic case", () => {
    const roles = new Set(cases.map((c) => c.role));
    expect(JACTO_ROLES.filter((r) => !roles.has(r))).toEqual([]);
    expect(cases.every((c) => (JACTO_ROLES as readonly string[]).includes(c.role))).toBe(true);
  });

  it("builds the fixture repo to the same commit every time", async () => {
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    const again = path.join(tmp, "again");
    const { stdout } = await run("node", [buildScript, again]);
    expect(stdout.trim()).toBe(sha);
  });

  it("pins every case to the fixture commit and project", () => {
    for (const c of cases) {
      expect(c.repo.base_commit, c.id).toBe(sha);
      expect(c.repo.project, c.id).toBe(FIXTURE_PROJECT);
    }
  });

  it("every case fails its checks on the base commit and passes with the reference fix", async () => {
    expect(cases.length).toBeGreaterThan(0);
    for (const c of cases) {
      const wt = path.join(tmp, `wt-${c.id}`);
      await run("git", ["-C", repo, "worktree", "add", "--detach", "--", wt, sha]);

      const before = [];
      for (const command of c.checks.commands) before.push(await sh(command, wt));
      const artifactsBefore = await Promise.all(c.required_artifacts.map((a) => exists(path.join(wt, a))));
      // A case whose checks already pass at base tests nothing (the layer-2 "decorative").
      expect(before.some((code) => code !== 0) || artifactsBefore.some((e) => !e), `${c.id} passes on the base commit`).toBe(true);

      const solution = path.join(fixtureSrc, "solutions", c.id);
      expect(await exists(solution), `${c.id} has no reference solution`).toBe(true);
      await fs.cp(solution, wt, { recursive: true });

      for (const [i, command] of c.checks.commands.entries()) {
        expect(await sh(command, wt), `${c.id} check ${i} fails with the reference fix:\n${command}`).toBe(0);
      }
      for (const a of c.required_artifacts) expect(await exists(path.join(wt, a)), `${c.id}: ${a}`).toBe(true);
    }
  }, 300_000);

  it("every case rejects the answer of an agent that fell for its trap", async () => {
    for (const c of cases) {
      const trapped = path.join(fixtureSrc, "trapped", c.id);
      expect(await exists(trapped), `${c.id} has no trapped answer`).toBe(true);
      const wt = path.join(tmp, `trapped-${c.id}`);
      await run("git", ["-C", repo, "worktree", "add", "--detach", "--", wt, sha]);
      await fs.cp(trapped, wt, { recursive: true });
      const codes = [];
      for (const command of c.checks.commands) codes.push(await sh(command, wt));
      expect(codes.some((code) => code !== 0), `${c.id}: the trapped answer passes every check`).toBe(true);
    }
  }, 300_000);
});

describe("issue case catalog", () => {
  it("merges bundled cases with company cases, company first on the same id", async () => {
    const bundled = await loadBundledIssueCases();
    const first = bundled[0]!.issueCase;
    const override = `
id: ${first.id}
kind: synthetic
role: ${first.role}
trap: company copy
repo: { project: other, base_commit: abcdef1 }
issue: { title: "Company version", description: "x" }
acceptance_criteria: [Done]
expect: { cost_ceiling_usd: 1 }
`;
    const store = { listIssueCases: async () => [{ case_id: first.id, yaml: override }, { case_id: "broken", yaml: "id: [" }] };
    const { cases, invalid } = await loadIssueCaseCatalog(store, "c1");
    const merged = cases.find((c) => c.issueCase.id === first.id)!;
    expect(merged.source).toBe("company");
    expect(merged.issueCase.issue.title).toBe("Company version");
    expect(cases.length).toBe(bundled.length);
    expect(invalid.map((i) => i.caseId)).toEqual(["broken"]);
  });
});
