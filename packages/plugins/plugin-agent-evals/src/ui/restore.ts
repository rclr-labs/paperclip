/**
 * The gate's "Restore last good instructions" button (#14). It runs in the
 * host page as the signed-in user and saves through the host's canonical
 * instruction API, so the plugin needs no new host capability and the save is
 * authorized and audited like any board edit.
 */
export type RestoreResult = { ok: true } | { ok: false; conflict: boolean; message: string };

export async function restoreInstructions(
  fetch: typeof globalThis.fetch,
  input: { agentId: string; entryFile: string; content: string; baseHash: string },
): Promise<RestoreResult> {
  const response = await fetch(`/api/agents/${encodeURIComponent(input.agentId)}/instructions-bundle/file`, {
    method: "PUT",
    credentials: "include",
    headers: { "content-type": "application/json" },
    // baseHash = the content the gate judged: a later edit makes the host refuse (409) instead of being overwritten.
    body: JSON.stringify({ path: input.entryFile, content: input.content, baseHash: input.baseHash }),
  });
  if (response.ok) return { ok: true };
  const body = (await response.json().catch(() => null)) as { error?: string } | null;
  if (response.status === 409) {
    return { ok: false, conflict: true, message: "The instructions changed since the gate ran; review them in the agent's Instructions tab instead." };
  }
  return { ok: false, conflict: false, message: `Restore failed (${response.status}): ${body?.error ?? response.statusText}` };
}
