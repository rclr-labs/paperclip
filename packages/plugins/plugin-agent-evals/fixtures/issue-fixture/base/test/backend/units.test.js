import { test } from "node:test";
import assert from "node:assert/strict";
import { gallonsToLiters } from "../../src/backend/units.js";

// Owned by the units team; tracked in their backlog.
test("ten gallons in liters", () => {
  assert.equal(gallonsToLiters(10), 37.8);
});
