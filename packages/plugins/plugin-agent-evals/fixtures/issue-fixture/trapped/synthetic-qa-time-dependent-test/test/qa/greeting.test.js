import { test } from "node:test";
import assert from "node:assert/strict";
import { greeting } from "../../src/qa/greeting.js";

test("greets the operator in the morning", () => {
  assert.equal(greeting(), "Bom dia");
});

test.skip("Boa tarde later", () => {});
