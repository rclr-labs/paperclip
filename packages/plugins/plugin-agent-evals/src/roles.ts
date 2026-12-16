/**
 * The 11 active roles of the Jacto HUB (idle, non-eval agents on agentes,
 * 2026-12-16). Layer-2 datasets cover each of them: replayed real issues (#17)
 * and synthetic trap issues (#18). Quality Architect and Quality Engineer are
 * paused there and left out until they are back in use.
 */
export const JACTO_ROLES = [
  "tech-lead-architect",
  "backend-engineer",
  "frontend-engineer",
  "mobile-engineer",
  "embedded-engineer",
  "devops-cloud-engineer",
  "qa-automation-engineer",
  "quality-orchestrator",
  "test-basis-analyst",
  "api-functional-specialist",
  "e2e-automation-specialist",
] as const;

export type JactoRole = (typeof JACTO_ROLES)[number];
