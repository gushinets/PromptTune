import { expect, it } from "vitest";
import { compareInstant } from "../shared/instant";

it.each([
  ["2027-01-02T00:00:00Z", "2027-01-02T03:00:00+03:00", 0],
  ["2027-01-02T00:00:00Z", "2027-01-02T00:00:01Z", -1],
  ["2027-01-02T00:00:01Z", "2027-01-02T00:00:00Z", 1],
  ["invalid", "invalid", "unknown"],
  [undefined, undefined, "unknown"],
  [null, "2027-01-02T00:00:00Z", "unknown"],
  ["2027-01-02T00:00:00Z", "", "unknown"],
] as const)("compares %s against %s as %s", (left, right, expected) => {
  expect(compareInstant(left, right)).toBe(expected);
});
