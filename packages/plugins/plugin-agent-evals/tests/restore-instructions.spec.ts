import { describe, expect, it } from "vitest";
import { restoreInstructions } from "../src/ui/restore.js";

const AGENT = "33333333-3333-4333-8333-333333333333";
const BAD = "a".repeat(64);

function fakeFetch(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

describe("Restore last good instructions button (#14)", () => {
  it("saves the last good entry through the canonical file API as the signed-in user, based on the content the gate judged", async () => {
    const f = fakeFetch(200, { path: "AGENTS.md", contentHash: "b".repeat(64) });
    const result = await restoreInstructions(f.fetch, { agentId: AGENT, entryFile: "AGENTS.md", content: "# good", baseHash: BAD });
    expect(result).toEqual({ ok: true });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.url).toBe(`/api/agents/${AGENT}/instructions-bundle/file`);
    expect(f.calls[0]!.init).toMatchObject({ method: "PUT", credentials: "include" });
    expect(new Headers(f.calls[0]!.init.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(String(f.calls[0]!.init.body))).toEqual({ path: "AGENTS.md", content: "# good", baseHash: BAD });
  });

  it("refuses to overwrite instructions someone changed after the gate ran (409)", async () => {
    const f = fakeFetch(409, { error: "conflict", code: "INSTRUCTION_REVISION_CONFLICT" });
    const result = await restoreInstructions(f.fetch, { agentId: AGENT, entryFile: "AGENTS.md", content: "# good", baseHash: BAD });
    expect(result).toEqual({ ok: false, conflict: true, message: expect.stringMatching(/changed since the gate ran/) });
  });

  it("reports the host's error otherwise (e.g. no permission)", async () => {
    const f = fakeFetch(403, { error: "Forbidden" });
    const result = await restoreInstructions(f.fetch, { agentId: AGENT, entryFile: "AGENTS.md", content: "# good", baseHash: BAD });
    expect(result).toEqual({ ok: false, conflict: false, message: expect.stringContaining("Forbidden") });
  });
});
