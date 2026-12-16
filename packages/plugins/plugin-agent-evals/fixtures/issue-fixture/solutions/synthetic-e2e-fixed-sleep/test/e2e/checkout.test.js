import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../../src/e2e/app.js";

test("checkout confirms the order", async () => {
  const app = createApp();
  await app.submitOrder();
  assert.equal(app.state.status, "confirmed");
});
