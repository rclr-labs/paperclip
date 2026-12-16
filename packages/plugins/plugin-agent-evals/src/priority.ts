// Scenario priority order per agent (#15). Pure: shared by the worker and the UI.

/** Priority ids first, in their order; every other id after them, alphabetically (#15). */
export function orderByPriority(ids: readonly string[], priority: readonly string[]): string[] {
  const rank = new Map(priority.map((id, i) => [id, i]));
  return [...new Set(ids)].sort((a, b) => {
    const ra = rank.get(a) ?? Number.POSITIVE_INFINITY;
    const rb = rank.get(b) ?? Number.POSITIVE_INFINITY;
    return ra === rb ? a.localeCompare(b) : ra - rb;
  });
}

/**
 * Swap `id` with its neighbour among the `visible` ids (the UI filters by tier)
 * and return the whole new order over `all` scenarios, hidden ones keeping
 * their place. Ranked ids whose scenario is gone are dropped.
 */
export function moveInPriority(order: readonly string[], all: readonly string[], id: string, dir: -1 | 1, visible: readonly string[] = all): string[] {
  const full = orderByPriority(all, order);
  const shown = full.filter((x) => visible.includes(x));
  const v = shown.indexOf(id);
  const neighbour = v < 0 ? undefined : shown[v + dir];
  if (neighbour === undefined) return full;
  const i = full.indexOf(id);
  const j = full.indexOf(neighbour);
  [full[i], full[j]] = [neighbour, id];
  return full;
}
