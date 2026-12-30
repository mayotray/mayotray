import { expect, it } from "vitest";
import { run } from "@mayotray/host";
import { createTimesheets } from "@mayotray/timesheets";
import { loadTimesheetsWasm } from "@mayotray/timesheets/node";

const wasm = new WebAssembly.Module(loadTimesheetsWasm());
const kit = createTimesheets({ wasm });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const { state } = kit.init({ ctx, policy: { weekStartDay: 1 } });

function apply(metadata) {
  const edits = [{ op: "recordEntry", entry: {
    id: "e", workerId: "w", workDay: 0, startMs: 0, endMs: 60000,
    kind: "work", costCode: "job", hourlyRateMinor: 2400, metadata,
  } }];
  const frame = JSON.stringify({ v: 1, op: "apply", ctx, state, baseTx: "0", edits });
  return new TextDecoder().decode(run(wasm, new TextEncoder().encode(frame)));
}

it("returns the same raw refusal for either metadata key order", () => {
  expect(JSON.parse(apply({ a: "ok" })).ok).toBe(true);
  const z = "z".repeat(513), a = "a".repeat(514);
  const invalid = apply({ "!": "x", z });
  expect(JSON.parse(invalid)).toMatchObject({ ok: false, code: "LimitExceeded" });
  expect(apply({ z, "!": "x" })).toBe(invalid);
  const oversized = apply({ a, z });
  expect(JSON.parse(oversized)).toMatchObject({ ok: false, code: "LimitExceeded", details: { observed: 514 } });
  expect(apply({ z, a })).toBe(oversized);
});
