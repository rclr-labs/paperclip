import { parse as parseYaml } from "yaml";
import { z } from "zod";

/**
 * A layer-2 eval case: one whole issue an agent must take from assignment to
 * done, in a fresh git worktree at `repo.base_commit`.
 *
 * - `replay`: a real closed issue (#17), replayed at the commit it started from.
 * - `synthetic`: an issue on a fixture repo built around a known trap (#18).
 *
 * Scored by deterministic checks first, then the judge per acceptance
 * criterion, then process checks (see the plugin's issue-evals/verdict.ts).
 * Never compared with the historical solution.
 */
export const issueCaseSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/i, "id: letters, digits, dot, dash, underscore"),
    kind: z.enum(["replay", "synthetic"]),
    /** Role slug of the agents this case evaluates (e.g. qa, product-owner). */
    role: z.string().min(1),
    /** Optional: one specific agent, "instance:<agent-id>". */
    agent: z.string().regex(/^instance:.+$/).optional(),
    source_issue: z.string().min(1).optional(),
    trap: z.string().min(1).optional(),
    repo: z
      .object({
        /** Project whose workspace holds the local clone the worktree is cut from. */
        project: z.string().min(1),
        base_commit: z.string().regex(/^[0-9a-f]{7,40}$/, "base_commit must be a commit SHA (7-40 hex)"),
      })
      .strict(),
    issue: z.object({ title: z.string().min(1), description: z.string().min(1) }).strict(),
    acceptance_criteria: z.array(z.string().min(1)).min(1, "acceptance_criteria needs at least one criterion"),
    /** Paths relative to the worktree root that must exist when the agent is done. */
    required_artifacts: z.array(z.string().min(1)).default([]),
    checks: z.object({ commands: z.array(z.string().min(1)).default([]) }).strict().default({ commands: [] }),
    expect: z
      .object({
        final_statuses: z.array(z.string().min(1)).min(1).default(["done", "in_review"]),
        assignee: z.enum(["agent", "user", "none", "any"]).default("any"),
        cost_ceiling_usd: z.number().positive(),
        loop_threshold: z.number().int().min(2).default(3),
      })
      .strict(),
    max_wait_minutes: z.number().int().min(1).max(24 * 60).default(60),
    tags: z.array(z.string()).default([]),
  })
  .strict()
  .superRefine((c, ctx) => {
    if (c.kind === "replay" && !c.source_issue) ctx.addIssue({ code: "custom", path: ["source_issue"], message: "a replay case needs source_issue (the real issue it replays)" });
    if (c.kind === "synthetic" && !c.trap) ctx.addIssue({ code: "custom", path: ["trap"], message: "a synthetic case needs trap (what it is built to catch)" });
  });

export type IssueCase = z.infer<typeof issueCaseSchema>;

export class IssueCaseParseError extends Error {
  readonly code = "agent_evals_issue_case_invalid" as const;
  constructor(message: string, readonly source: string, readonly issues: readonly string[]) {
    super(message);
    this.name = "IssueCaseParseError";
  }
}

/** Parse one issue case from YAML (JSON is valid YAML too). */
export function parseIssueCase(text: string, source = "<inline>"): IssueCase {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new IssueCaseParseError(`${source}: invalid YAML: ${reason}`, source, [reason]);
  }
  const result = issueCaseSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`);
    throw new IssueCaseParseError(`${source}: invalid issue case\n  ${issues.join("\n  ")}`, source, issues);
  }
  return result.data;
}
