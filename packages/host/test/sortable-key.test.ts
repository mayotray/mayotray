import { expect, it } from "vitest";
import { decodeSortableKey, encodeSortableKey } from "../src/sortable-key.js";

it("refuses noncanonical, truncated, and out-of-range sortable keys", () => {
  for (const value of ["-0", "02", "2\n", "9223372036854775808", "-9223372036854775809"]) {
    expect(() => encodeSortableKey([{ kind: "int", value }])).toThrow(TypeError);
  }
  expect(() => encodeSortableKey([{ kind: "str", value: "\ud800" }])).toThrow(TypeError);
  for (const key of ['"0A"', '"0"', '"0100"', '"010001"', '"01ff0000"', '"03"', '"0302"', '"05"', '""\n', "03"]) {
    expect(() => decodeSortableKey(key)).toThrow(TypeError);
  }
});
