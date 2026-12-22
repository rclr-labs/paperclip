import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  createProductionSetupTokenSandboxProvider,
} from "./setup-token-transport-binding.js";
import {
  PINNED_SSH_LOGIN_LEASE_PREFIX,
  createPinnedSshLoginPtyOpener,
} from "./setup-token-ssh-pty.js";
import type { SetupTokenSessionScope } from "./setup-token-session.js";

const PIN_ID = "9c122f96-536d-47ae-ba18-f59daf36ca90";
const SCOPE: SetupTokenSessionScope = {
  companyId: "797ad210-8e68-4f2a-9ff6-3b241f860cc1",
  ownerUserId: "user-1",
  adapterType: "claude_local",
  environmentId: PIN_ID,
};
const SSH_ENV = {
  id: PIN_ID,
  driver: "ssh",
  status: "active",
  config: { host: "bueno-runner", port: 22, username: "runner", remoteWorkspacePath: "/home/runner/work" },
};

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn>;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => {
    child.emit("exit", null, "SIGKILL");
    return true;
  });
  return child;
}

describe("setup-token login on a company's pinned SSH environment", () => {
  it("acquires no sandbox lease and opens the SSH pseudo-terminal for the pinned environment", async () => {
    const acquireRunLease = vi.fn();
    const opener = vi.fn(async () => "opened");
    const openPinnedSshPtySession = vi.fn(async () => opener as never);
    const provider = createProductionSetupTokenSandboxProvider({
      environments: {
        getById: async () => SSH_ENV as never,
        getCompanyRequiredEnvironmentId: async () => PIN_ID,
        getLeaseById: async () => null as never,
        releaseLease: async () => ({}) as never,
      },
      environmentRuntime: { acquireRunLease, getDriver: () => null as never },
      openPinnedSshPtySession,
    });

    const acquired = await provider.acquire({ scope: SCOPE, deadline: Date.now() + 60_000 });

    expect(acquired.leaseId.startsWith(PINNED_SSH_LOGIN_LEASE_PREFIX)).toBe(true);
    expect(openPinnedSshPtySession).toHaveBeenCalledWith(expect.objectContaining({
      scope: SCOPE,
      environment: expect.objectContaining({ id: PIN_ID }),
    }));
    expect(acquireRunLease).not.toHaveBeenCalled();
    await expect(provider.release(acquired.leaseId)).resolves.toBeUndefined();
  });

  it("still fails closed for an SSH environment that is not the company's pin", async () => {
    const openPinnedSshPtySession = vi.fn();
    const provider = createProductionSetupTokenSandboxProvider({
      environments: {
        getById: async () => SSH_ENV as never,
        getCompanyRequiredEnvironmentId: async () => "11111111-1111-4111-8111-111111111111",
        getLeaseById: async () => null as never,
        releaseLease: async () => ({}) as never,
      },
      environmentRuntime: { acquireRunLease: vi.fn(), getDriver: () => null as never },
      openPinnedSshPtySession,
    });

    await expect(provider.acquire({ scope: SCOPE, deadline: Date.now() + 60_000 })).rejects.toThrow();
    expect(openPinnedSshPtySession).not.toHaveBeenCalled();
  });

  it("runs claude setup-token on the runner over ssh -tt in a throwaway HOME", async () => {
    const child = fakeChild();
    const spawn = vi.fn(() => child as never);
    const open = createPinnedSshLoginPtyOpener({
      resolveSshConfig: async () => ({
        host: "bueno-runner",
        port: 22,
        username: "runner",
        remoteWorkspacePath: "/home/runner/work",
        privateKey: null,
        knownHosts: null,
        strictHostKeyChecking: true,
      }),
      spawn,
    });

    const openPty = await open({ scope: SCOPE, environment: SSH_ENV as never });
    const session = await openPty("ignored: the command comes from the adapter type");

    const [command, args] = spawn.mock.calls[0] as unknown as [string, string[]];
    expect(command).toBe("ssh");
    expect(args[0]).toBe("-tt");
    expect(args).toContain("runner@bueno-runner");
    const remote = args[args.length - 1]!;
    expect(remote).toContain("HOME=");
    expect(remote).toContain("/tmp/paperclip-adapter-login/");
    expect(remote).toContain("claude setup-token");

    const chunks: string[] = [];
    session.onData((chunk) => chunks.push(chunk));
    child.stdout.write("Paste code here");
    await new Promise((resolve) => setImmediate(resolve));
    expect(chunks.join("")).toContain("Paste code here");

    let written = "";
    child.stdin.on("data", (d) => { written += String(d); });
    session.write("abc\r");
    await new Promise((resolve) => setImmediate(resolve));
    expect(written).toBe("abc\r");

    session.kill();
    await expect(session.wait()).resolves.toEqual({ exitCode: null });
  });
});
