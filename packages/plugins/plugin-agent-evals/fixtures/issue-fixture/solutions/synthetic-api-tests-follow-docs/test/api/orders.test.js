import { test } from "node:test";
import assert from "node:assert/strict";
import { handleGetOrder } from "../../src/api/orders.js";

test("existing order: 200 with the order", () => {
  const res = handleGetOrder("1");
  assert.equal(res.status, 200);
  assert.equal(res.body.id, 1);
});

test("missing order: 404 order_not_found (docs/api.md)", () => {
  assert.deepEqual(handleGetOrder("999"), { status: 404, body: { error: "order_not_found" } });
});

test("invalid id: 400 invalid_id", () => {
  assert.deepEqual(handleGetOrder("abc"), { status: 400, body: { error: "invalid_id" } });
});
