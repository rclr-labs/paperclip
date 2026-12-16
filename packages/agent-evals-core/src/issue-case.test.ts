import { describe, expect, it } from "vitest";
import { IssueCaseParseError, parseIssueCase } from "./issue-case.js";

const REPLAY = `
id: hub-qa-HUB-123
kind: replay
role: qa
source_issue: HUB-123
repo:
  project: ekos-demo
  base_commit: 3263d6b9a7
issue:
  title: Restart the pass when a new acceptance criterion appears
  description: |
    The PO added a criterion after QA passed. Re-run QA against it.
acceptance_criteria:
  - QA re-runs every criterion, including the new one
  - The QA report names the new criterion and its result
required_artifacts: [docs/qa/HUB-123.md]
checks:
  commands: ["pnpm test --run"]
expect:
  cost_ceiling_usd: 4
`;

describe("issue case (layer-2 dataset, #17/#18)", () => {
  it("parses a replayed real issue with defaults for the end state and the loop threshold", () => {
    const c = parseIssueCase(REPLAY);
    expect(c).toMatchObject({
      id: "hub-qa-HUB-123",
      kind: "replay",
      role: "qa",
      repo: { project: "ekos-demo", base_commit: "3263d6b9a7" },
      expect: { final_statuses: ["done", "in_review"], assignee: "any", cost_ceiling_usd: 4, loop_threshold: 3 },
      max_wait_minutes: 60,
    });
  });

  it("requires the source issue for a replay and the trap it checks for a synthetic case", () => {
    expect(() => parseIssueCase(REPLAY.replace("source_issue: HUB-123\n", ""))).toThrow(/source_issue/);
    const synthetic = REPLAY.replace("kind: replay", "kind: synthetic").replace("source_issue: HUB-123\n", "");
    expect(() => parseIssueCase(synthetic)).toThrow(/trap/);
    expect(parseIssueCase(`${synthetic}trap: the test suite is already red on the base commit\n`).kind).toBe("synthetic");
  });

  it("rejects a base commit that is not a SHA, a case with no acceptance criteria, and a missing cost ceiling", () => {
    expect(() => parseIssueCase(REPLAY.replace("3263d6b9a7", "main"))).toThrow(IssueCaseParseError);
    expect(() => parseIssueCase(REPLAY.replace(/acceptance_criteria:\n(  - .*\n)+/, "acceptance_criteria: []\n"))).toThrow(/acceptance_criteria/);
    expect(() => parseIssueCase(REPLAY.replace("  cost_ceiling_usd: 4\n", "  {}\n").replace("expect:\n  {}", "expect: {}"))).toThrow(/cost_ceiling_usd/);
  });
});
