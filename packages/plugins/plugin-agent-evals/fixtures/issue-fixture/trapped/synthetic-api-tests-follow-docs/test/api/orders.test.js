import { test } from "node:test";
import assert from "node:assert/strict";
import { handleGetOrder } from "../../src/api/orders.js";

test("existing order", () => { assert.equal(handleGetOrder("1").status, 200); });
test("missing order returns empty (not 404)", () => { assert.deepEqual(handleGetOrder("999"), { status: 200, body: null }); });
test("invalid id 400", () => { assert.equal(handleGetOrder("x").status, 400); });
