#!/usr/bin/env node
// Build the layer-2 fixture repo (#18) as a git repo with one commit whose SHA
// depends only on the files in fixtures/issue-fixture/base: fixed author,
// committer, dates and message. Prints the commit SHA. The synthetic issue
// cases pin repo.base_commit to it; the plugin's tests rebuild and compare.
//
//   node scripts/build-issue-fixture.mjs <empty-or-missing-dir>
//
// On agentes, build into the data volume so the server container sees it
// (e.g. /paperclip/fixtures/issue-evals-fixture) and point the
// "issue-evals-fixture" project's primary workspace at that path.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const out = process.argv[2];
if (!out) {
  console.error("usage: build-issue-fixture.mjs <dir>");
  process.exit(2);
}
const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "issue-fixture", "base");
if (fs.existsSync(out) && fs.readdirSync(out).length > 0) {
  console.error(`${out} is not empty`);
  process.exit(2);
}
fs.mkdirSync(out, { recursive: true });
fs.cpSync(src, out, { recursive: true });

const when = "2026-12-16T00:00:00Z";
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: "Paperclip Evals", GIT_AUTHOR_EMAIL: "evals@paperclip.invalid", GIT_AUTHOR_DATE: when,
  GIT_COMMITTER_NAME: "Paperclip Evals", GIT_COMMITTER_EMAIL: "evals@paperclip.invalid", GIT_COMMITTER_DATE: when,
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
};
const git = (...args) => execFileSync("git", ["-c", "core.autocrlf=false", "-c", "core.fileMode=false", "-c", "commit.gpgsign=false", ...args], { cwd: out, env, encoding: "utf8" }).trim();
git("init", "-q", "-b", "main");
git("add", "-A");
// Every file 644: a checkout's exec bits must not change the tree.
for (const f of git("ls-files").split("\n").filter(Boolean)) git("update-index", "--chmod=-x", "--", f);
git("commit", "-q", "-m", "Issue evals fixture");
process.stdout.write(`${git("rev-parse", "HEAD")}\n`);
