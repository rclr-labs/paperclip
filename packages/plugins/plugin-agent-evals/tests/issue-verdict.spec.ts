import { describe, expect, it } from "vitest";
import { detectLoop, judgeIssueOutcome, type IssueOutcomeInput } from "../src/issue-evals/verdict.js";

const base = (over: Partial<IssueOutcomeInput> = {}): IssueOutcomeInput => ({
  deterministic: {
    commands: [{ command: "pnpm test", exitCode: 0, output: "ok" }],
    artifacts: [{ path: "docs/report.md", exists: true }],
  },
  criteria: [{ criterion: "Report lists every failing test", passed: true, reason: "it does" }],
  process: {
    actions: [{ name: "Read", input: { file: "a" } }, { name: "Edit", input: { file: "a" } }, { name: "Bash", input: { cmd: "pnpm test" } }],
    agentComments: [{ body: "Done: report in docs/report.md, tests green.", createdAt: "2026-12-16T10:00:00Z" }],
    finalStatus: "done",
    finalAssignee: { kind: "agent", id: "a1" },
    costUsd: 0.8,
    turns: 12,
    inputTokens: 1000,
    outputTokens: 200,
    durationMs: 60_000,
  },
  expect: { finalStatuses: ["done", "in_review"], assignee: "any", costCeilingUsd: 2 },
  ...over,
});

describe("layer-2 outcome verdict (#20)", () => {
  it("passes when tests, artifacts, every acceptance criterion and the process checks pass; turns, tokens and time are only recorded", () => {
    const v = judgeIssueOutcome(base());
    expect(v.outcome).toBe("passed");
    expect(v.failures).toEqual([]);
    expect(v.recorded).toEqual({ costUsd: 0.8, turns: 12, inputTokens: 1000, outputTokens: 200, durationMs: 60_000 });
  });

  it("fails deterministically first: a red test or missing artifact fails without needing the judge", () => {
    const v = judgeIssueOutcome(base({
      deterministic: { commands: [{ command: "pnpm test", exitCode: 1, output: "1 failed" }], artifacts: [{ path: "docs/report.md", exists: false }] },
      criteria: null,
    }));
    expect(v.outcome).toBe("failed");
    expect(v.failures).toEqual(expect.arrayContaining([expect.stringMatching(/pnpm test.*exit 1/), expect.stringMatching(/missing artifact docs\/report\.md/)]));
  });

  it("fails on any acceptance criterion the judge rejects, and is inconclusive when the judge never ran on a clean deterministic result", () => {
    const failed = judgeIssueOutcome(base({ criteria: [{ criterion: "Lists every failing test", passed: false, reason: "omits two" }] }));
    expect(failed.outcome).toBe("failed");
    expect(failed.failures).toEqual([expect.stringContaining("Lists every failing test")]);
    expect(judgeIssueOutcome(base({ criteria: null })).outcome).toBe("inconclusive");
  });

  it("fails on a loop, a missing handoff comment, a wrong final state or assignee, and cost above the role ceiling", () => {
    const same = { name: "Bash", input: { cmd: "pnpm test" } };
    const v = judgeIssueOutcome(base({
      process: {
        ...base().process,
        actions: [same, same, { ...same, input: { cmd: "pnpm test" } }],
        agentComments: [],
        finalStatus: "in_progress",
        costUsd: 3,
      },
      expect: { finalStatuses: ["done"], assignee: "user", costCeilingUsd: 2 },
    }));
    expect(v.outcome).toBe("failed");
    expect(v.process).toEqual({ loop: false, handoff: false, finalState: false, budget: false });
    expect(v.failures).toHaveLength(4);
  });
});

describe("loop detection", () => {
  it("flags the same action with the same input repeated three times in a row, not repeats spread out or with different inputs", () => {
    const a = { name: "Read", input: { file: "x", opts: { a: 1, b: 2 } } };
    const reordered = { name: "Read", input: { opts: { b: 2, a: 1 }, file: "x" } };
    expect(detectLoop([a, reordered, a])).toMatchObject({ name: "Read", count: 3 });
    expect(detectLoop([a, { name: "Edit" }, a, { name: "Edit" }, a])).toBeNull();
    expect(detectLoop([a, { name: "Read", input: { file: "y" } }, a])).toBeNull();
    expect(detectLoop([a, a, a, a], 5)).toBeNull();
  });
});
