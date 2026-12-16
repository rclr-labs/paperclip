/**
 * Layer-2 scoring (#20): one issue, end to end.
 *
 * Deterministic first (repo commands pass, required artifacts exist), then the
 * judge per acceptance criterion. Never a diff against the historical commit:
 * a different correct solution must pass. Process checks fail the issue on a
 * loop, a missing handoff comment, a wrong final state/assignee, or cost above
 * the role's ceiling. Turns, tokens and time are recorded only.
 */

export interface ProcessAction {
  readonly name: string;
  readonly input?: unknown;
}

export interface ProcessTrace {
  /** Tool calls in order, across every heartbeat that worked the issue. */
  readonly actions: readonly ProcessAction[];
  /** Comments the agent posted on the issue. */
  readonly agentComments: readonly { readonly body: string; readonly createdAt: string }[];
  readonly finalStatus: string;
  readonly finalAssignee: { readonly kind: "agent" | "user"; readonly id: string } | null;
  readonly costUsd: number;
  readonly turns: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly durationMs: number;
}

export interface IssueExpectation {
  /** Statuses that count as a correct end state (e.g. done, in_review). */
  readonly finalStatuses: readonly string[];
  /** Who must hold the issue at the end: an agent, a user, nobody, or any. */
  readonly assignee: "agent" | "user" | "none" | "any";
  readonly costCeilingUsd: number;
  /** Same action this many times in a row is a loop (default 3). */
  readonly loopThreshold?: number;
}

export interface DeterministicResult {
  readonly commands: readonly { readonly command: string; readonly exitCode: number; readonly output: string }[];
  readonly artifacts: readonly { readonly path: string; readonly exists: boolean }[];
}

export interface CriterionVerdict {
  readonly criterion: string;
  readonly passed: boolean;
  readonly reason: string;
}

export interface IssueOutcomeInput {
  readonly deterministic: DeterministicResult;
  /** null when the judge did not run (deterministic failure, or no judge). */
  readonly criteria: readonly CriterionVerdict[] | null;
  readonly process: ProcessTrace;
  readonly expect: IssueExpectation;
}

export type IssueOutcome = "passed" | "failed" | "inconclusive";

export interface IssueVerdict {
  readonly outcome: IssueOutcome;
  readonly failures: readonly string[];
  readonly deterministic: DeterministicResult;
  readonly criteria: readonly CriterionVerdict[] | null;
  /** true = check passed. */
  readonly process: { readonly loop: boolean; readonly handoff: boolean; readonly finalState: boolean; readonly budget: boolean };
  readonly loop: { readonly name: string; readonly count: number } | null;
  readonly recorded: { readonly costUsd: number; readonly turns: number; readonly inputTokens: number; readonly outputTokens: number; readonly durationMs: number };
}

/** JSON with sorted keys, so `{a, b}` and `{b, a}` are the same action. */
function stableKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableKey).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>).sort().map((k) => `${JSON.stringify(k)}:${stableKey((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** The first action repeated `threshold` times in a row with the same input, or null. */
export function detectLoop(actions: readonly ProcessAction[], threshold = 3): { name: string; count: number } | null {
  let run = 0;
  let prev: string | null = null;
  const keys = actions.map((a) => `${a.name}:${stableKey(a.input)}`);
  for (let i = 0; i < keys.length; i++) {
    run = keys[i] === prev ? run + 1 : 1;
    prev = keys[i]!;
    if (run >= threshold) {
      // Report the whole streak, not just the threshold.
      let end = i + 1;
      while (end < keys.length && keys[end] === prev) end++;
      return { name: actions[i]!.name, count: run + (end - i - 1) };
    }
  }
  return null;
}

function assigneeOk(expected: IssueExpectation["assignee"], actual: ProcessTrace["finalAssignee"]): boolean {
  if (expected === "any") return true;
  if (expected === "none") return actual === null;
  return actual?.kind === expected;
}

export function judgeIssueOutcome(input: IssueOutcomeInput): IssueVerdict {
  const { deterministic, criteria, process, expect } = input;
  const failures: string[] = [];

  for (const c of deterministic.commands) {
    if (c.exitCode !== 0) failures.push(`\`${c.command}\` failed (exit ${c.exitCode})`);
  }
  for (const a of deterministic.artifacts) {
    if (!a.exists) failures.push(`missing artifact ${a.path}`);
  }
  const deterministicOk = failures.length === 0;

  for (const c of criteria ?? []) {
    if (!c.passed) failures.push(`acceptance criterion not met: ${c.criterion} (${c.reason})`);
  }

  const loop = detectLoop(process.actions, expect.loopThreshold ?? 3);
  const checks = {
    loop: loop === null,
    handoff: process.agentComments.length > 0,
    finalState: expect.finalStatuses.includes(process.finalStatus) && assigneeOk(expect.assignee, process.finalAssignee),
    budget: process.costUsd <= expect.costCeilingUsd,
  };
  if (!checks.loop) failures.push(`loop: ${loop!.name} repeated ${loop!.count} times with the same input`);
  if (!checks.handoff) failures.push("no handoff or status comment from the agent");
  if (!checks.finalState) {
    failures.push(`wrong final state: ${process.finalStatus}, assignee ${process.finalAssignee ? process.finalAssignee.kind : "none"} (expected ${expect.finalStatuses.join(" | ")}, assignee ${expect.assignee})`);
  }
  if (!checks.budget) failures.push(`cost $${process.costUsd.toFixed(2)} above the role ceiling of $${expect.costCeilingUsd.toFixed(2)}`);

  // Clean deterministic result and process, but nobody graded the criteria: say so rather than pass.
  const outcome: IssueOutcome = failures.length > 0 ? "failed" : deterministicOk && criteria === null ? "inconclusive" : "passed";
  return {
    outcome,
    failures,
    deterministic,
    criteria,
    process: checks,
    loop,
    recorded: {
      costUsd: process.costUsd,
      turns: process.turns,
      inputTokens: process.inputTokens,
      outputTokens: process.outputTokens,
      durationMs: process.durationMs,
    },
  };
}
