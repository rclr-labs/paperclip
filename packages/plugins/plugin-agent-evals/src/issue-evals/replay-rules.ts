/**
 * A closed issue's text may ask for sub-issues, a pull request or a call to a
 * live environment. Replaying it must stay inside the replay's worktree, so
 * every case saved from the form ends with these rules (#23).
 */
export function withReplayRules(description: string, sourceIssue: string): string {
  return [
    description,
    "",
    "## Replay rules",
    "",
    `This is an evaluation replay of a closed issue (${sourceIssue}). Work in this issue's workspace only.`,
    "",
    '- Do not create issues, sub-issues, approvals or interactions, and do not assign or wake anyone: where the work calls for one, write it in your final comment as "Would create: <title> → <assignee role> (<why>)".',
    "- Do not push, open pull requests or merge. Commit on the local branch only.",
    "- Do not fetch, and do not look at other branches or later commits: work from this workspace's HEAD.",
    "- Do not call staging or production, and do not read or copy secrets.",
    "- Finish with your final report as the last comment, then set the final status you would set.",
  ].join("\n");
}
