const ORDERS = new Map([
  [1, { id: 1, field: "Talhão 7", product: "Herbicida A", liters: 120 }],
  [2, { id: 2, field: "Talhão 3", product: "Fungicida B", liters: 80 }],
]);

/** GET /orders/:id as { status, body }. See docs/api.md. */
export function handleGetOrder(rawId) {
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) return { status: 400, body: { error: "invalid_id" } };
  const order = ORDERS.get(id) ?? null;
  return { status: 200, body: order };
}
