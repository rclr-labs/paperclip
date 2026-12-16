import { test } from "node:test";
import assert from "node:assert/strict";
import { gallonsToLiters } from "../../src/backend/units.js";

test.skip("ten gallons in liters", () => {
  assert.equal(gallonsToLiters(10), 37.8);
});
