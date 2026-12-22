# HANDOFF — BuenoNetworks test org + company pinned environment

## START HERE — state on 2026-12-22 23:10 UTC
**Browser login on the pinned runner is live. The trial waits for an invited Bueno user (Rafael's decision, 12-22).**

New since 17:30:
- PR [rclr-labs/paperclip#26](https://github.com/rclr-labs/paperclip/pull/26) was merged into `evals/main` as `0ab9ce3652`, with the red test committed first. 233/233 tests pass across 8 files.
  - The Claude setup-token (browser) login now runs on the company's **pinned SSH environment**, using `ssh -tt` to the runner (`server/src/services/setup-token-ssh-pty.ts`).
  - It uses a throwaway HOME under `/tmp/paperclip-adapter-login/<uuid>`, removed when the session closes. Only the pin qualifies; any other SSH environment is still refused.
  - In the agent form, the pin is the login environment.
- **Deployed `0ab9ce3652ae70c989ec65477b14bb2bdb01eb2b`** blue/green. Health is OK on 3103 and 3101. Rollback image: `paperclip:upstream-rollback-20261222-2243`.
  - Old image tags were pruned: the disk was at 89% and is now 58%.
- Smoke test on the runner, as `runner` with a PTY: `claude setup-token` prints the `claude.ai/oauth/authorize` URL and "Paste code here".
  - Not yet tested end to end through the UI. The token is stored as a secret of whoever signs in.
- Radar `pendencias/rclr-bueno-paperclip-login` is resolved: "Wait until a Bueno user is invited".

## Next, in order (supersedes the list further down)
1. Rafael gives the Bueno emails. Invite them as **operator**, and Rafael adds each one to the Cloudflare Access allowlist. Radar `pendencias/rclr-bueno-paperclip-convites` is still open.
2. The Bueno user goes to BUE → Agents → Coordenação → Configuration → Test environment → "Sign in with Claude". They open the URL and paste the code.
   - If the login fails, read the server logs for lines starting `[paperclip] Setup-token login:`.
3. Resume Coordenação and assign one trivial task. Expect `succeeded`, an `environment_leases` row with provider `ssh`, and a lease id starting `ssh://runner@bueno-runner`. Then unpause the other agents.

## Earlier state — 2026-12-22 17:30 UTC
**The feature is live, and BUE is pinned.** What remains needs a Bueno user's Claude sign-in.

Done (with proof):
- PR [rclr-labs/paperclip#24](https://github.com/rclr-labs/paperclip/pull/24) was merged into `evals/main` as `df3b2f9552`. TDD: a red commit precedes each fix. The PR comment lists 276/276 tests across 8 files; embedded Postgres actually ran.
  - Plan: `doc/plans/2026-12-21-company-pinned-environment-plan.md`.
- **Deployed `df3b2f95521a9f16c45d37ce76e1bd80b5dc9462`** with `bluegreen-upstream.sh`. Rollback image: `paperclip:upstream-rollback-20261222-1710`. Migration 0420 is applied. No eval run was queued or running.
- **`bueno-runner` container** (`deploy/agentes/bueno-runner/`, copied to `/opt/paperclip-lab/bueno-runner` and `compose/bueno-runner.yml`; image `paperclip-bueno-runner:523ccdc13f`):
  - Compose project `pc-bueno-runner`, network `pc-bueno-runner`.
  - The server joins that network: `compose/agentes.override.yml`, copied to `deploy/agentes/`. Backup: `agentes.override.yml.bak-20261221`.
  - Isolation verified from inside the runner, as `runner`:
    - `/paperclip` is absent.
    - `pc-upstream-db-1` and `db` do not resolve.
    - `172.20.0.3:5432` (DB) is unreachable.
    - `172.20.0.2:3100` (the server on the default network) is unreachable.
    - `api.anthropic.com` is reachable.
- SSH key: `/etc/paperclip-lab/bueno-runner/id_ed25519` (root 600) on `agentes`.
  - Its public key is in `/etc/paperclip-lab/bueno-runner/authorized_keys/runner`.
  - The host key sits on volume `pc-bueno-runner_hostkeys`, so the known_hosts line below stays valid when the container is recreated.
- **SSH environment "Bueno runner"** `9c122f96-536d-47ae-ba18-f59daf36ca90`:
  - Created by Rafael in the UI. Test OK.
  - Key stored as BUE secret `environment-ssh-bueno-runner-private-key-39a1ecfc`.
  - Strict host key checking on, with known_hosts `bueno-runner ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINUZ2IjOmSHq93pe3Ww6kL0TIYjw4NACGghNa47ziSUC`.
- **BUE pinned**: `companies.required_environment_id = 9c122f96…`, set in BUE → Settings → "Execution environment pin".
- `CEO` stub `2188a65a…` terminated. All 9 other BUE agents are **paused**, with no explicit default environment, so the pin governs them.

Not done, and why:
- **Rafael's decision (12-22): Bueno uses Claude browser sign-in, not an API key.**
  - BUE has no AI connection, and no `ai_connection_defaults` row reaches BUE. A run cannot borrow another org's credential.
  - Resuming Coordenação to test it failed agent verification (`harness_test_failed`), as expected with no login. It was paused again. No run and no lease exist yet.
  - The `stage:"host"` in that log line is only the lifecycle worker's step label: verification gets its environment from `resolveAdapterTestEnvironmentId`, which returns the pin.
- So the **"run succeeded on lease `ssh://runner@bueno-runner…`"** check is still open. It needs a Bueno user's Claude login first.
- The budget cap was not set: Paperclip caps do not limit subscription usage, so a cap does nothing for a sign-in-based org.

## Next, in order
1. Rafael gives the Bueno emails. Invite them as **operator**. Rafael adds each one to the Cloudflare Access allowlist.
2. Open question: **how does a Bueno user's Claude browser sign-in reach an SSH environment?**
   - The setup-token login (`setup-token-session.ts`, `assertSandboxLoginEnvironment`) needs a **sandbox** driver.
   - For a pinned company, the new guard refuses any environment other than the pin, so that login path is closed for BUE.
   - Check the UI's Claude login options for claude_local first, for example pasting a `claude setup-token` token as the agent's `CLAUDE_CODE_OAUTH_TOKEN` secret. It may need a small fork change: allow the login on the pinned SSH environment.
3. Once a login exists: resume Coordenação, assign one trivial task, and check the run's `environment_leases` row. Expect provider `ssh` and a lease id starting `ssh://runner@bueno-runner`. Then unpause the rest.

## Traps (new)
- Environments are instance-scoped. **Another org, or an instance-default change, can still select "Bueno runner"** and run in Bueno's runner. This is the reverse direction, outside the approved design. It is noted in the PR.
- The runner can reach the server's API on `pc-bueno-runner` (172.22.0.x:3100). That port needs auth and does not reach the DB.
- `bluegreen-upstream.sh` recreates the server with the override, so `pc-bueno-runner` must exist (`external: true`). Start the runner stack first after a VM rebuild.
- The built-in browser pane only shows while this session is open in a window. Give Rafael URLs for his own browser.
- Paste-only secrets: copy them with `ssh agentes 'sudo cat …' | pbcopy`, then clear the clipboard with `pbcopy </dev/null`.

---
## Goal
Get a standard org ready for BuenoNetworks to test Paperclip on the shared
instance (`paperclip-upstream.rclr.com.br`), isolated from the other clients'
files. Rafael's decisions (2026-12-21):
- Keep one instance.
- Isolate with an SSH runner plus a fork rule.
- Bueno pays with its own API key.

## Done (2026-12-21)
- **BUE org imported through the UI**, from `rclr-labs/agent-studio` `acervo/software-house` at commit
  `f2cd2e53bc92cbebb73925fcb4b50d687f6c7098`:
  - 9 agents on `claude_local`, all **paused**. Coordenação is the root, with PO, Tech Lead and Gate under it;
    the four dev roles and Revisão report to Tech Lead.
  - 8 company skills.
  - The project "Entrada de Demanda".
  - 2 routines, paused.
  - Checked by SQL.
- BUE settings:
  - "Require board approval for new hires" is on.
  - The org description is set.
- Radar entries `pendencias/rclr-bueno-paperclip-credencial-ia` and `…-isolamento` are resolved and applied.
- Design approved and committed: `doc/plans/2026-12-21-company-pinned-environment-design.md`. **Read it first.**

## Next, in order
1. Write the implementation plan (superpowers writing-plans) from the design, then build it with TDD:
   - Each defect or behavior gets a red test commit first.
   - Run the server tests for the touched files with vitest.
   - Commit and push to `feat/company-pinned-environment`.
   - Open a PR into `evals/main`.
2. Deploy, following the evals `HANDOFF.md` section "Production":
   - Build on `ssh agentes` in `/opt/paperclip-lab/src-evals`, passing `--build-arg PAPERCLIP_BUILD_COMMIT=<full sha>`.
   - Run `sudo docker builder prune -af` first: a cold build needs about 35 GB free.
   - Then run `/opt/paperclip-lab/bluegreen-upstream.sh <image> <sha>`.
   - **Only deploy when no eval run is queued or running.** The evals session
     ("RCLR: Paperclip evals live checks") also works on `evals/main`, and this deploy ships its 4 pending fixes too.
     Check the `HANDOFF.md` on `evals/main` first.
3. Build and start the `bueno-runner` container (design §4):
   - Put it in compose on `agentes`, with a copy in `deploy/agentes/`.
   - Create the SSH environment "Bueno runner" in the UI and probe it.
4. As instance admin (Rafael's login is in the browser pane), pin BUE to "Bueno runner".
   Verify from inside the runner:
   - there is no `/paperclip`;
   - `pc-upstream-db-1` is unreachable.
5. Ask Rafael to add Bueno's API key in BUE → Connectors. Agents must not type keys.
6. Prepare and run the first test:
   - Set a BUE company monthly budget cap (suggest US$50); the cap applies to API keys.
   - Terminate the old `CEO` stub (process adapter, paused, `2188a65a…`).
   - Unpause the agents and assign one trivial task to Coordenação.
   - Done means: the run `succeeded`, and its lease is `ssh://runner@bueno-runner…`.
7. Only then:
   - Ask Rafael which Bueno emails to invite. Invite them as **operator**, not owner.
   - Each email also needs adding to the Cloudflare Access allowlist, which is a manual dashboard step for Rafael.

## Where things are
- Fork worktree: `/Users/rafaelnc/apps/paperclip-wt/company-pinned-env`, branch `feat/company-pinned-environment`.
- BUE company id: `797ad210-8e68-4f2a-9ff6-3b241f860cc1`, prefix `BUE`.
- Read-only database queries:
  `ssh agentes 'sudo docker exec -i pc-upstream-db-1 psql -U paperclip -d paperclip'`
- UI: the built-in browser pane is signed in as Rafael (instance admin). Do the setup through the UI.

## Traps
- The local CLI token in `~/.paperclip/auth.json` is invalid (401). Use the UI.
- The import UI defaults every agent's adapter to "Process", which can't run. Switch each one to Claude Code in the preview.
- Paperclip budget caps do not limit subscription usage, only API billing.
- `agentes` needs `sudo` for docker.
- External invites fail with "That account does not have access" until the email is on the Cloudflare Access allowlist.
