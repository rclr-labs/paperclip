import { describe, expect, it } from "vitest";
import { moveInPriority, orderByPriority } from "../src/priority.js";

describe("scenario priority order (#15)", () => {
  it("puts ranked ids first in rank order, the rest alphabetically, without duplicates", () => {
    expect(orderByPriority(["c", "a", "b", "a"], ["b"])).toEqual(["b", "a", "c"]);
    expect(orderByPriority(["a", "b"], ["zzz-gone", "b", "a"])).toEqual(["b", "a"]);
  });

  it("moves a scenario past its visible neighbour, keeping hidden scenarios (other tiers) ranked", () => {
    // Full order: b, a, h, c — h is hidden by the tier filter.
    const all = ["a", "b", "c", "h"];
    const visible = ["a", "b", "c"];
    expect(moveInPriority(["b", "a", "h"], all, "c", -1, visible)).toEqual(["b", "c", "h", "a"]);
    expect(moveInPriority(["b", "a", "h"], all, "b", 1, visible)).toEqual(["a", "b", "h", "c"]);
  });

  it("is a no-op at the ends and for unknown ids", () => {
    expect(moveInPriority([], ["a", "b"], "a", -1)).toEqual(["a", "b"]);
    expect(moveInPriority([], ["a", "b"], "b", 1)).toEqual(["a", "b"]);
    expect(moveInPriority([], ["a", "b"], "x", 1)).toEqual(["a", "b"]);
  });

  it("drops ranked ids whose scenario no longer exists", () => {
    expect(moveInPriority(["gone", "b"], ["a", "b"], "a", -1)).toEqual(["a", "b"]);
  });
});
