import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readInstructionSnapshot } from "../src/instruction-snapshot.js";

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function bundleDir(files: Record<string, Buffer | string>) {
  const root = mkdtempSync(path.join(tmpdir(), "evals-snapshot-"));
  for (const [name, bytes] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), bytes);
  }
  return root;
}

describe("instruction snapshot of a gated agent (#14)", () => {
  it("reads the entry file the agent record points at, hashed over raw bytes like the host's contentHash (BOM included)", async () => {
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("# QA\nReject without evidence.\n")]);
    const root = bundleDir({ "AGENTS.md": bytes, "notes/extra.md": "not the entry" });
    const snapshot = await readInstructionSnapshot({ adapterConfig: { instructionsBundleMode: "managed", instructionsRootPath: root, instructionsEntryFile: "AGENTS.md" } });
    expect(snapshot).toEqual({ entryFile: "AGENTS.md", content: bytes.toString("utf8"), hash: sha256(bytes) });
  });

  it("honours a non-default entry file", async () => {
    const root = bundleDir({ "ROLE.md": "role" });
    const snapshot = await readInstructionSnapshot({ adapterConfig: { instructionsRootPath: root, instructionsEntryFile: "ROLE.md" } });
    expect(snapshot?.entryFile).toBe("ROLE.md");
    expect(snapshot?.content).toBe("role");
  });

  it("falls back to the legacy instructionsFilePath when the record has no root", async () => {
    const root = bundleDir({ "AGENTS.md": "legacy" });
    const snapshot = await readInstructionSnapshot({ adapterConfig: { instructionsFilePath: path.join(root, "AGENTS.md") } });
    expect(snapshot).toMatchObject({ entryFile: "AGENTS.md", content: "legacy" });
  });

  it("returns null when the agent has no instructions, the file is missing, or the entry escapes the root", async () => {
    const root = bundleDir({ "AGENTS.md": "x" });
    expect(await readInstructionSnapshot({ adapterConfig: {} })).toBeNull();
    expect(await readInstructionSnapshot({ adapterConfig: null })).toBeNull();
    expect(await readInstructionSnapshot({ adapterConfig: { instructionsRootPath: root, instructionsEntryFile: "MISSING.md" } })).toBeNull();
    expect(await readInstructionSnapshot({ adapterConfig: { instructionsRootPath: root, instructionsEntryFile: "../AGENTS.md" } })).toBeNull();
  });
});
