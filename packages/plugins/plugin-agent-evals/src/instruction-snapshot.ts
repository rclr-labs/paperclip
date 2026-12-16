import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

/** The instruction entry an eval run judged; the gate's Restore button puts it back (#14). */
export interface InstructionSnapshot {
  entryFile: string;
  content: string;
  /** sha256 of the raw bytes: the same value the host reports as `contentHash` on a save. */
  hash: string;
}

/**
 * Read an agent's instruction entry from where its record says it lives.
 *
 * `ctx.agents.getRuntime` is reserved for the plugin that owns the agent's
 * lifecycle, so the gate cannot use it on the company's real agents. Their
 * record does carry `instructionsRootPath` (the host's managed bundle root), and
 * the worker runs on the same host, so the file is read directly — read only,
 * never written: restoring goes through the host's API as the signed-in user.
 */
export async function readInstructionSnapshot(agent: { adapterConfig?: Record<string, unknown> | null }): Promise<InstructionSnapshot | null> {
  const config = agent.adapterConfig ?? {};
  const str = (key: string) => (typeof config[key] === "string" && (config[key] as string).trim() ? (config[key] as string) : null);
  let root = str("instructionsRootPath");
  let entryFile = str("instructionsEntryFile") ?? "AGENTS.md";
  const legacy = str("instructionsFilePath");
  if (!root && legacy && path.isAbsolute(legacy)) {
    root = path.dirname(legacy);
    entryFile = path.basename(legacy);
  }
  if (!root || !path.isAbsolute(root)) return null;
  const absolute = path.resolve(root, entryFile);
  const relative = path.relative(path.resolve(root), absolute);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
  const bytes = await fs.readFile(absolute).catch(() => null);
  if (!bytes) return null;
  return { entryFile, content: bytes.toString("utf8"), hash: createHash("sha256").update(bytes).digest("hex") };
}
