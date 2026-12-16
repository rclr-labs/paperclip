import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { IssueCaseParseError, parseIssueCase, type IssueCase } from "@paperclipai/agent-evals-core";

/** Project whose primary workspace holds the clone built by scripts/build-issue-fixture.mjs. */
export const FIXTURE_PROJECT = "issue-evals-fixture";

export interface CatalogIssueCase {
  readonly issueCase: IssueCase;
  readonly source: "bundled" | "company";
  readonly yaml: string;
}

/** `dist/worker.js` and `src/*.ts` both sit one level below the package root. */
export function bundledIssueCasesDir(moduleUrl: string = import.meta.url): string {
  return path.resolve(path.dirname(fileURLToPath(moduleUrl)), "..", "issue-cases");
}

async function walk(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const out: string[] = [];
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(full)));
    else if (/\.ya?ml$/.test(e.name)) out.push(full);
  }
  return out.sort();
}

export async function loadBundledIssueCases(dir = bundledIssueCasesDir()): Promise<CatalogIssueCase[]> {
  const files = await walk(dir);
  return Promise.all(
    files.map(async (f) => {
      const yaml = await fs.readFile(f, "utf8");
      return { issueCase: parseIssueCase(yaml, path.relative(dir, f)), source: "bundled" as const, yaml };
    }),
  );
}

/**
 * Bundled cases (the synthetic trap set) plus the company's imported ones. A
 * company case with the same id overrides the bundled one; unparseable stored
 * cases are reported, not fatal.
 */
export async function loadIssueCaseCatalog(
  store: { listIssueCases(companyId: string): Promise<{ case_id: string; yaml: string }[]> },
  companyId: string,
  bundledDir?: string,
): Promise<{ cases: CatalogIssueCase[]; invalid: { caseId: string; error: string }[] }> {
  const byId = new Map<string, CatalogIssueCase>();
  for (const c of await loadBundledIssueCases(bundledDir)) byId.set(c.issueCase.id, c);
  const invalid: { caseId: string; error: string }[] = [];
  for (const row of await store.listIssueCases(companyId)) {
    try {
      byId.set(row.case_id, { issueCase: parseIssueCase(row.yaml, row.case_id), source: "company", yaml: row.yaml });
    } catch (err) {
      invalid.push({ caseId: row.case_id, error: err instanceof IssueCaseParseError ? err.message : String(err) });
    }
  }
  return { cases: [...byId.values()].sort((a, b) => a.issueCase.id.localeCompare(b.issueCase.id)), invalid };
}
