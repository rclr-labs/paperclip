# Company pinned execution environment — implementation plan

> For agentic workers: execute task by task with superpowers:executing-plans; each behavior gets a red test commit before the fix.

**Goal:** an instance admin pins a company to one environment; no run of that company executes anywhere else.

**Architecture:** a nullable `companies.required_environment_id` (FK `RESTRICT`). The run-start
selection overrides every other input with the pin and fails closed when the pin is unusable;
workspace preparation re-reads the pin from the DB after lease acquisition. Config-time guards
return 422 `environment_pinned_by_company` so users see why. Only instance admins change the pin.

**Tech stack:** TypeScript, Express, drizzle-orm, zod, vitest (embedded Postgres + supertest).

**Spec:** `doc/plans/2026-12-21-company-pinned-environment-design.md` (approved; do not redesign).

## Global constraints

- Branch `feat/company-pinned-environment`, PR into `evals/main`.
- Error code for config-time refusals: `environment_pinned_by_company` (HTTP 422).
- Error code for delete/archive refusals: `environment_pinned_by_company` (HTTP 409).
- Never fall back to `local` when a company is pinned.
- Migration number `0420`, generated with `pnpm --filter @paperclipai/db generate`.
- No Docker on the Mac.

## Shared helper (used by every task)

`server/src/services/company-pinned-environment.ts`:

```ts
export const ENVIRONMENT_PINNED_BY_COMPANY = "environment_pinned_by_company";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Reads the company's pin straight from the DB. Non-company scopes ("instance") return null. */
export async function readCompanyRequiredEnvironmentId(db: Db, companyId: string): Promise<string | null>;
/** 422 environment_pinned_by_company when a pinned company selects another environment. */
export function assertSelectionMatchesPin(pin: string | null, environmentId: string | null | undefined): void;
```

`environmentService(db)` gains `getCompanyRequiredEnvironmentId(companyId)` (delegates to the helper)
and `listCompaniesPinning(environmentId)`. The shared guard calls the first method only when it
exists (`typeof svc.getCompanyRequiredEnvironmentId === "function"`), so existing route-test mocks
that only provide `getById` keep working.

## Task 1: Data + company PATCH (instance admin only)

**Files:** `packages/db/src/schema/companies.ts`, migration `0420_*`, `packages/shared/src/validators/company.ts`,
shared `Company` type, `server/src/routes/companies.ts`; test `server/src/__tests__/company-pinned-environment-routes.test.ts`.

- Column: `requiredEnvironmentId: uuid("required_environment_id").references(() => environments.id, { onDelete: "restrict" })`.
- `updateCompanySchema`: `requiredEnvironmentId: z.string().uuid().nullable().optional()`.
- Route: if `body.requiredEnvironmentId !== undefined && body.requiredEnvironmentId !== existingCompany.requiredEnvironmentId`
  → `assertInstanceAdmin(req)`; non-null target must exist and not be archived, else 422. Unchanged value from owners passes.
- Red tests: owner PATCH changing the pin → 403; instance admin → 200; owner PATCH with the same value → 200; archived target → 422.

## Task 2: Run-start enforcement (the boundary)

**Files:** `server/src/services/heartbeat/environment-selection.ts` (after the forced-k8s block, ≈`:280`),
`server/src/services/heartbeat/workspace-preparation.ts` (after the allowlist check, ≈`:1186`);
test `server/src/__tests__/heartbeat-pinned-environment.test.ts` (embedded Postgres, modeled on `heartbeat-local-environment.test.ts`).

- Selection: `pin = await readCompanyRequiredEnvironmentId(db, agent.companyId)`. If set: `env = getById(pin)`;
  missing or archived → `throw new Error("Company is pinned to execution environment <id>, which is missing or archived; refusing to run elsewhere.")`;
  else `selectedEnvironmentId = pin`. Skip the forced-k8s block when pinned (pin wins; the allowlist backstop still applies).
- Preparation: re-read the pin from the DB; if set and `selectedEnvironment.id !== pin` → throw (fail the run).
- Embedded tests (Local is unique per instance, so the pin target is Local):
  1. Control: agent default = SSH env at `127.0.0.1:1` (refused fast), no pin → run `failed`.
  2. Red: same agent, company pinned to Local → run `succeeded`, lease on Local.
  3. Archived pin, agent default null → run `failed`, no lease on Local.

## Task 3: Config-time guards

**Files:** `server/src/services/environment-selection.ts`, `server/src/routes/agents.ts`
(`assertAgentDefaultEnvironmentSelection`, create/hire/PATCH default fill), `server/src/services/agent-environment-test.ts`
(`resolveAdapterTestEnvironmentId`); test additions in `company-pinned-environment-routes.test.ts`.

- Shared guard: skip non-uuid company ids (`"instance"`); pinned and `environmentId !== pin` → 422 code above.
  This covers projects, issues, agent env selection, copilot probe, sandbox device/setup-token login, voice.
- `assertAgentDefaultEnvironmentSelection`: same rule.
- Agent create, hire, PATCH: for a pinned company an empty/null `defaultEnvironmentId` becomes the pin;
  `inheritRuntimeFrom=caller` hires get the pin as `defaultEnvironmentId` too.
- `resolveAdapterTestEnvironmentId`: pinned → explicit other env 422, otherwise return the pin (never `null` = host).
- Red tests: project/issue selection of another env for a pinned company → 422; agent PATCH to another env → 422; unpinned unchanged.

## Task 4: Delete/archive refusal

**Files:** `server/src/routes/environments.ts` (`PATCH /environments/:id` with `status: "archived"`, `DELETE /environments/:id`),
`server/src/services/environments.ts` (`listCompaniesPinning`).

- Before any write: if any company pins the environment → 409 `environment_pinned_by_company` listing company ids.
- FK `RESTRICT` is the DB backstop for delete.
- Red tests: archive and delete of a pinned environment → 409; unpinned → unchanged.

## Task 5: UI (minimal)

- Company settings shows "Execution environment pin" to instance admins only: a select of active environments + "None".
  Non-admins see the pinned name read-only. No other UI.

## Task 6: Runner + deploy (infra)

- `deploy/agentes/bueno-runner/` (Dockerfile + compose snippet); build on `agentes` only.
- Blue/green per `HANDOFF.md` "Production", only with no queued/running eval run.

## Verification

- `pnpm --filter @paperclipai/server exec vitest run <touched tests>` — confirm tests executed, not skipped.
- `pnpm -r typecheck` (or the server/shared/db packages).
