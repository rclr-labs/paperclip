import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../../src/e2e/app.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("checkout confirms the order", async () => {
  const app = createApp();
  app.submitOrder();
  await sleep(500);
  assert.equal(app.state.status, "confirmed");
});
