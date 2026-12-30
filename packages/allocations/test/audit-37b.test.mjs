import { expect, it } from "vitest";
import { run } from "@mayotray/host";
import { createAllocations } from "@mayotray/allocations";
import { loadAllocationsWasm } from "@mayotray/allocations/node";

const wasm = new WebAssembly.Module(loadAllocationsWasm());
const kit = createAllocations({ wasm });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const { state } = kit.init({ ctx });

function apply(metadata) {
  const edits = [{
    op: "createSchedule", scheduleId: "s", currency: "USD", metadata,
    periods: [{ periodId: "p", startMs: "0", endMs: "1" }],
    plan: { method: "even_periods", targetTotalMinor: "1", remainderPolicy: "largest_remainder" },
  }];
  const frame = JSON.stringify({ v: 1, op: "apply", ctx, state, baseTx: "0", edits });
  return new TextDecoder().decode(run(wasm, new TextEncoder().encode(frame)));
}

it("returns the same raw refusal for either metadata key order", () => {
  expect(JSON.parse(apply({ a: "ok" })).ok).toBe(true);
  const z = "z".repeat(513), a = "a".repeat(514);
  const invalid = apply({ "!": "x", z });
  expect(JSON.parse(invalid)).toMatchObject({ ok: false, code: "InvalidId" });
  expect(apply({ z, "!": "x" })).toBe(invalid);
  const oversized = apply({ a, z });
  expect(JSON.parse(oversized)).toMatchObject({ ok: false, code: "LimitExceeded", details: { observed: 514 } });
  expect(apply({ z, a })).toBe(oversized);
  const large = { a: "x".repeat(8193), z: "y".repeat(8194) };
  expect(JSON.parse(apply(large)).details.observed).toBe(8193);
  expect(apply({ z: large.z, a: large.a })).toBe(apply(large));
});
