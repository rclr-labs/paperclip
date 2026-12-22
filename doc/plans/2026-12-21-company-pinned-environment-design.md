# Company pinned execution environment — design

Status: approved by Rafael on 2026-12-21. Fork-only change for now
(`rclr-labs/paperclip`); the generic part may go upstream later.

## Problem

One Paperclip instance (`agentes` VM, container `pc-upstream-server-1`) hosts
several client organizations: RCLR, Hub-Inovação-Jacto, BestCode and
BuenoNetworks. Every `claude_local` run executes in the server container as the
`node` user, and that user can read every company's folder under
`/paperclip/instances/upstream/companies/*`, plus `secrets/` and `workspaces/`.
A BuenoNetworks user could ask an agent to read another client's files.

Configuration alone cannot close this:

- Environments are instance-scoped (migration `0105`). The per-company check
  `assertEnvironmentSelectionForCompany` ignores `_companyId`.
- The `operator` membership role, which external users get, holds
  `agents:configure` and `environments:manage`. Imported agents also have
  `canCreateAgents`. Any of them can switch an agent back to the `local`
  environment.

## Goal

An instance admin can pin a company to one execution environment. After that,
no agent run of that company executes anywhere else, whatever its agents,
projects, issues or members configure. BuenoNetworks is pinned to an SSH
runner container that cannot see `/paperclip` or the database.

Out of scope: per-company environment lists, UI beyond what is needed to set
the pin, and pinning probes that never execute agent work.

## Design

### 1. Data

- New nullable column `companies.required_environment_id uuid`, FK to
  `environments.id` with `ON DELETE RESTRICT`. Deleting or archiving the pinned
  environment must fail, never silently unpin the company. Archiving must also
  be refused while any company pins the environment.
- Migration `0420_*` generated with `pnpm --filter @paperclipai/db generate`.
- `updateCompanySchema` accepts `requiredEnvironmentId: uuid | null`.
- `PATCH /companies/:companyId`: changing `requiredEnvironmentId` requires
  `assertInstanceAdmin(req)`. Company owners and operators get 403. A CEO agent
  cannot change it either, because it only gets `updateCompanyBrandingSchema`.

### 2. Run start: the security boundary

Every run path (assignments, routines, chat, email, evals, `inheritRuntimeFrom`)
goes through `heartbeat.ts` → `selectHeartbeatEnvironment`.

- `server/src/services/heartbeat/environment-selection.ts`, after the resolver
  (≈`:221`): if the run's company has `requiredEnvironmentId`, set
  `selectedEnvironmentId` to it. This overrides the agent's default, the
  instance default, the low-trust issue environment and the forced-Kubernetes
  redirect. If the pinned environment is missing or archived, fail the run with
  a clear error. Never fall back to `local`.
- `server/src/services/heartbeat/workspace-preparation.ts` ≈`:1162-1186`, next
  to `evaluateExecutionAllowlist`: after `acquireForRun`, if the company is
  pinned and `acquiredEnvironment.environment.id !== requiredEnvironmentId`,
  throw and fail the run. This is defense in depth against any future path that
  bypasses selection.

### 3. Config time: clear errors, not the boundary

- `server/src/services/environment-selection.ts`
  `assertEnvironmentSelectionForCompany` loads the company. If it is pinned and
  the selected environment is not the pinned one, it returns 422
  `environment_pinned_by_company`.
- `assertAgentDefaultEnvironmentSelection` (`routes/agents.ts` ≈`:1988`) has
  its own copy of the logic. Make it apply the same rule.
- For a pinned company, agent create, hire and `PATCH` fill an empty
  `defaultEnvironmentId` with the pinned id. `inheritRuntimeFrom=caller` gets
  the same treatment.
- Probes and logins that lease an environment for a company
  (`agent-environment-test.ts`, `device-login-service.ts`,
  `setup-token-transport-binding.ts`, `copilot-connection-probe.ts`) refuse a
  non-pinned environment for a pinned company, because on `local` they run on
  the host.
- Writes with no guard (config revision rollback `routes/agents.ts:4238`,
  `plugin-agent-clone.ts:289`, `built-in-agents.ts`,
  `plugin-managed-agents.ts`) are not patched one by one. The run-start check
  stops them.

### 4. Runner container (infra, `agentes` VM)

- Compose service `bueno-runner` in `/opt/paperclip-lab/compose`, copied into
  `deploy/agentes/` in this repo:
  - Image: Debian slim with `openssh-server`, `node` (same major as the server),
    `git`, `tar` and the Claude CLI on the login-profile `PATH`.
  - Its own volume for `/home/runner/work`. It does **not** mount
    `pc-upstream_paperclip-data`.
  - Its own Docker network `pc-bueno-runner`. The server joins that network
    too. The runner is **not** on `pc-upstream_default`, so it cannot reach
    `pc-upstream-db-1`.
  - sshd: key-only, user `runner`, no root login, no published host port.
  - Outbound internet is allowed, because it needs `api.anthropic.com`.
- SSH environment `Bueno runner`: host `bueno-runner`, port 22, user `runner`,
  `remoteWorkspacePath=/home/runner/work`, `privateKeySecretRef` set to a
  BuenoNetworks company secret, `knownHosts` pinned.
- The runner reaches the Paperclip API only through the callback bridge
  (`queue_v1`, polled by the server over SSH). It needs no network path to the
  server.

### 5. Tests (trophy: integration first, red before green)

- Integration with embedded Postgres, modeled on
  `heartbeat-local-environment.test.ts`: a pinned company whose agent's default
  is `local` runs on the pinned environment. With the pinned environment
  archived, the run fails and does not fall back to `local`.
- Route tests, modeled on `environment-selection-route-guards.test.ts`:
  - Agent create, `PATCH` and project/issue selection of a non-pinned
    environment for a pinned company return 422.
  - A non-admin `PATCH` of `requiredEnvironmentId` returns 403.
  - An instance admin's `PATCH` returns 200.
- Unit test: with the pin set, `selectHeartbeatEnvironment` overrides the
  low-trust and instance-default inputs.
- Deleting or archiving a pinned environment is refused.

### 6. Rollout

1. Branch `feat/company-pinned-environment`, cut from `evals/main` (production
   runs `evals/main`). Open a PR into `evals/main`.
2. Build on `agentes` and deploy with
   `/opt/paperclip-lab/bluegreen-upstream.sh` (see `HANDOFF.md`). Only deploy
   while no eval run is queued or running: a restart kills it. This deploy also
   ships the four evals fixes waiting on `evals/main`.
3. Start `bueno-runner`, create the SSH environment, and probe it from the UI.
4. As instance admin, pin BuenoNetworks to `Bueno runner`.
5. Verify from inside the runner that `/paperclip` does not exist and the
   database host is unreachable.
6. Rafael adds Bueno's API key in the UI. Set a monthly budget cap, unpause the
   agents, and run one trivial task on Coordenação. The run must succeed and
   its lease id must start with `ssh://runner@bueno-runner`.
