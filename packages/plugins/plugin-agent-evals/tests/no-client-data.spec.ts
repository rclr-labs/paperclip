import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * rclr-labs/paperclip is a PUBLIC repository. Replay cases (#17) are built from
 * real client issues and live only as company cases or in a private repo.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);

describe("no client data in this public repository", () => {
  it("tracks no replay case drafts", () => {
    expect(tracked.filter((f) => f.startsWith("doc/plans/evals-replay-cases/"))).toEqual([]);
  });

  it("tracks no issue case of kind replay", () => {
    const replays = tracked
      .filter((f) => /\.ya?ml$/.test(f) && !f.includes("node_modules/"))
      .filter((f) => /^kind:\s*replay\s*$/m.test(readFileSync(path.join(root, f), "utf8")));
    expect(replays).toEqual([]);
  });
});
