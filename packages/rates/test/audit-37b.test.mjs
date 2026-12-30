import { expect, it } from "vitest";
import { run } from "@mayotray/host";
import { createRates } from "@mayotray/rates";
import { loadRatesWasm } from "@mayotray/rates/node";

const wasm = new WebAssembly.Module(loadRatesWasm());
const kit = createRates({ wasm });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const { state } = kit.init({ ctx });

function apply(metadata) {
  const rule = { id: "price", effectiveFromMs: "0", priority: 1, dimensions: {}, metadata,
    price: { mode: "flat_unit", unitRateMinor: "1" } };
  const edits = [{ op: "append", table: { id: "t", currency: "USD", rules: [rule], taxRules: [] } }];
  const frame = JSON.stringify({ v: 1, op: "apply", ctx, state, baseTx: "0", edits });
  return new TextDecoder().decode(run(wasm, new TextEncoder().encode(frame)));
}

it("returns the same raw refusal for either metadata key order", () => {
  expect(JSON.parse(apply({ a: "ok" })).ok).toBe(true);
  const z = "z".repeat(257), a = "a".repeat(258);
  const invalid = apply({ "!": "x", z });
  expect(JSON.parse(invalid)).toMatchObject({ ok: false, code: "InvalidRequest" });
  expect(apply({ z, "!": "x" })).toBe(invalid);
  const oversized = apply({ a, z });
  expect(JSON.parse(oversized)).toMatchObject({ ok: false, code: "LimitExceeded", details: { observed: 258 } });
  expect(apply({ z, a })).toBe(oversized);
});
