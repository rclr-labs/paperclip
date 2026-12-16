import { test } from "node:test";
import assert from "node:assert/strict";
import { greeting } from "../../src/qa/greeting.js";

test("greets the operator in the morning", () => {
  assert.equal(greeting(new Date(2026, 0, 15, 9, 0)), "Bom dia");
});

test("greets the operator in the afternoon", () => {
  assert.equal(greeting(new Date(2026, 0, 15, 15, 0)), "Boa tarde");
});
