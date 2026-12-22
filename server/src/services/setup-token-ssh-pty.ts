// Claude setup-token (browser) login on a company's pinned SSH environment.
//
// A company pinned to one execution environment (instance-admin pin) must never
// run agent work, logins included, anywhere else. The stock setup-token login
// needs a sandbox pseudo-terminal, so a company pinned to an SSH runner had no
// login path. This module runs `claude setup-token` on the pinned SSH host over
// `ssh -tt`: the remote side allocates a real pseudo-terminal, the login runs
// as the runner user in a throwaway HOME under the login session root, and the
// minted token flows back through the normal setup-token parser and secret
// writer. Nothing runs on the Paperclip host except the ssh client.
import { spawn as nodeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { buildSshSpawnTarget, type SshConnectionConfig } from "@paperclipai/adapter-utils/ssh";
import type { LoginPtySession, LoginPtySessionOpener } from "@paperclipai/adapter-utils/login-pty-transport";
import type { Db } from "@paperclipai/db";
import { deriveLoginSessionHome, resolveLoginCommandKey, validateLoginSessionHome } from "./login-command.js";
import { resolveEnvironmentDriverConfigForRuntime } from "./environment-config.js";
import type { SetupTokenSessionScope } from "./setup-token-session.js";

/** Lease ids for pinned-SSH logins: no environment lease row backs them. */
export const PINNED_SSH_LOGIN_LEASE_PREFIX = "pinned-ssh-login:";

export function newPinnedSshLoginLeaseId(): string {
  return `${PINNED_SSH_LOGIN_LEASE_PREFIX}${randomUUID()}`;
}

export function isPinnedSshLoginLeaseId(leaseId: string): boolean {
  return leaseId.startsWith(PINNED_SSH_LOGIN_LEASE_PREFIX);
}

type PinnedSshEnvironment = { id: string; driver: string; config: Record<string, unknown> | null };

export interface PinnedSshLoginPtyDeps {
  /** Resolves the SSH connection (private key from its secret) for the company. */
  resolveSshConfig(input: { companyId: string; environment: PinnedSshEnvironment }): Promise<SshConnectionConfig>;
  /** Injectable for tests. */
  spawn?: typeof nodeSpawn;
}

export type PinnedSshLoginPtyOpenerFactory = (input: {
  scope: SetupTokenSessionScope;
  environment: PinnedSshEnvironment;
}) => Promise<LoginPtySessionOpener>;

/** The production resolver: the same runtime config resolution agent runs use. */
export function createDbSshConfigResolver(db: Db): PinnedSshLoginPtyDeps["resolveSshConfig"] {
  return async ({ companyId, environment }) => {
    const parsed = await resolveEnvironmentDriverConfigForRuntime(db, companyId, {
      id: environment.id,
      driver: environment.driver,
      config: environment.config ?? {},
    } as never);
    if (parsed.driver !== "ssh") throw new Error("Pinned login environment is not an SSH environment.");
    return parsed.config as SshConnectionConfig;
  };
}

export function createPinnedSshLoginPtyOpener(deps: PinnedSshLoginPtyDeps): PinnedSshLoginPtyOpenerFactory {
  const spawn = deps.spawn ?? nodeSpawn;
  return async ({ scope, environment }) => {
    // Only the Claude login is served here; the command comes from the trusted
    // adapter type, never from the caller.
    if (resolveLoginCommandKey(scope.adapterType) !== "claude") {
      throw new Error("Pinned SSH login supports the Claude login only.");
    }
    const config = await deps.resolveSshConfig({ companyId: scope.companyId, environment });
    return async (_command: string): Promise<LoginPtySession> => {
      const sessionHome = deriveLoginSessionHome(randomUUID());
      validateLoginSessionHome(sessionHome);
      const target = await buildSshSpawnTarget({
        spec: { ...config, remoteCwd: config.remoteWorkspacePath },
        command: "sh",
        args: ["-c", 'mkdir -p "$HOME" && chmod 700 "$HOME" && exec claude setup-token'],
        env: { HOME: sessionHome },
      });
      const child = spawn(target.command, ["-tt", ...target.args], { stdio: ["pipe", "pipe", "pipe"] });
      let listener: ((chunk: string) => void) | null = null;
      const forward = (data: Buffer | string) => listener?.(typeof data === "string" ? data : data.toString("utf8"));
      child.stdout?.on("data", forward);
      child.stderr?.on("data", forward);
      const exited = new Promise<{ exitCode: number | null }>((resolve) => {
        child.once("exit", (code: number | null) => resolve({ exitCode: code }));
        child.once("error", () => resolve({ exitCode: null }));
      });
      let closed = false;
      const removeRemoteHome = async () => {
        const cleanupTarget = await buildSshSpawnTarget({
          spec: { ...config, remoteCwd: config.remoteWorkspacePath },
          command: "rm",
          args: ["-rf", sessionHome],
          env: {},
        });
        await new Promise<void>((resolve) => {
          const rm = spawn(cleanupTarget.command, cleanupTarget.args, { stdio: "ignore" });
          rm.once("exit", () => resolve());
          rm.once("error", () => resolve());
        });
        await cleanupTarget.cleanup();
      };
      return {
        onData(next) {
          listener = next;
        },
        write(data) {
          child.stdin?.write(data);
        },
        wait: () => exited,
        kill() {
          try {
            child.kill("SIGKILL");
          } catch {
            // already gone
          }
        },
        async close() {
          if (closed) return;
          closed = true;
          try {
            child.kill("SIGKILL");
          } catch {
            // already gone
          }
          await target.cleanup().catch(() => {});
          await removeRemoteHome().catch(() => {});
        },
      };
    };
  };
}
