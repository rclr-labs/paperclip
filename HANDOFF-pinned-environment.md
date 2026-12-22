# HANDOFF — BuenoNetworks test org + company pinned environment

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
