import { describe, expect, it } from "vitest";
import { applyTransform, TrayError } from "../src/index.js";

describe("built-in transforms", () => {
  it("passes error codes through every transform", () => {
    const error = { kind: "errorCode" as const, value: "#DIV/0!" };
    expect(applyTransform("identity", error)).toEqual(error);
    expect(applyTransform("number:2", error)).toEqual(error);
    expect(applyTransform("currency:USD", error)).toEqual(error);
  });

  it("formats finite numbers without turning them into JS numbers in the scalar", () => {
    const bits = { kind: "floatBits" as const, value: "4092c00000000000" };
    expect(applyTransform("number:2", bits)).toEqual({ kind: "text", value: "1200.00" });
    expect(applyTransform("currency:USD", bits)).toEqual({ kind: "text", value: "USD 1200.00" });
    expect(applyTransform("", bits)).toEqual(bits);
  });

  it("maps non-finite floats to #NUM! rather than text", () => {
    const inf = { kind: "floatBits" as const, value: "7ff0000000000000" };
    expect(applyTransform("number:2", inf)).toEqual({ kind: "errorCode", value: "#NUM!" });
    expect(applyTransform("currency:EUR", inf)).toEqual({ kind: "errorCode", value: "#NUM!" });
  });

  it("converts exact integers and scaled minors to i64Decimal without dropping errors", () => {
    const error = { kind: "errorCode" as const, value: "#DIV/0!" };
    const bits = { kind: "floatBits" as const, value: "4024000000000000" };
    expect(applyTransform("i64", error)).toEqual(error);
    expect(applyTransform("minor:2", error)).toEqual(error);
    expect(applyTransform("i64", bits)).toEqual({ kind: "i64Decimal", value: "10" });
    expect(applyTransform("minor", bits)).toEqual({ kind: "i64Decimal", value: "1000" });
  });

  it("refuses unknown transforms", () => {
    expect(() => applyTransform("json", { kind: "blank" })).toThrow(TrayError);
    expect(() => applyTransform("currency:dollar", { kind: "bool", value: true })).toThrow(TrayError);
  });
});
