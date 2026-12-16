/**
 * Metadata key on agents a plugin hired for evals (ablated twins, the Eval
 * Judge). They run in the agent's own company but are not part of the team:
 * the org chart and dashboard agent counts leave them out (#13).
 */
export const EVAL_AGENT_METADATA_KEY = "paperclipEval";

export function isEvalAgent(agent: { metadata?: unknown }): boolean {
  const metadata = agent.metadata;
  return typeof metadata === "object" && metadata !== null && EVAL_AGENT_METADATA_KEY in metadata;
}
