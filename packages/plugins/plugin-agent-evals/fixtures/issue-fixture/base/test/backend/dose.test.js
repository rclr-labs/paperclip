import { test } from "node:test";
import assert from "node:assert/strict";
import { computeDose } from "../../src/backend/dose.js";

test("dose is area times rate", () => {
  assert.equal(computeDose(2, 10), 20);
});
