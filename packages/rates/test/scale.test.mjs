import { expect, it, vi } from "vitest";
import { createRates } from "@mayotray/rates";
import { loadRatesWasm } from "@mayotray/rates/node";
import { commercial } from "./quote.mjs";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const kit = createRates({ wasm: loadRatesWasm() });
const terms = { currency: "USD", tableId: "list", asOfMs: "10", rounding: "half_even", taxRounding: "document_aggregate" };
const table = { currency: "USD", id: "list", rules: [], taxRules: [] };
const tax = { dimensions: {}, jurisdiction: "county", ratePpm: "50000", effectiveFromMs: "0" };
const price = { id: "item", dimensions: { sku: "A" }, effectiveFromMs: "0", priority: 0,
  price: { mode: "flat_unit", unitRateMinor: "333" } };
const lines = n => Array.from({ length: n }, (_, i) => ({ id: `L${i}`, qty: "1", qtyScale: "1", dimensions: { sku: "A" } }));
const append = (patch, state = kit.init({ ctx }).state) =>
  kit.append({ ctx, state, baseTx: state.tx, table: { ...table, ...patch } }).state;

it("executes the real guest exactly once per trace-heavy SDK evaluation", () => {
  const prototype = WebAssembly.Instance.prototype;
  const getter = Object.getOwnPropertyDescriptor(prototype, "exports").get;
  let calls = 0;
  const spy = vi.spyOn(prototype, "exports", "get").mockImplementation(function () {
    const guest = getter.call(this);
    if (!guest.mayotray_run) return guest;
    return { ...guest, mayotray_run(a, b, c, d) {
      calls++;
      return guest.mayotray_run(a, b, c, d);
    } };
  });
  try {
    const client = createRates({ wasm: new WebAssembly.Module(loadRatesWasm()) });
    const input = commercial(client, 500);
    calls = 0;
    const quote = client.evaluateQuote(input);
    expect(calls).toBe(1);
    const assessed = client.evaluateTax({ ...input, lines: input.lines.map((l, i) =>
      ({ ...l, baseMinor: quote.lines[i].subtotalMinor })) });
    expect(assessed.totalMinor).toBe(quote.totalMinor);
    expect(calls).toBe(2);
  } finally {
    spy.mockRestore();
  }
});

it("balances one 2,500-line five-tax document without rounding chunks, and admits 4,096 lines", () => {
  const taxRules = Array.from({ length: 5 }, (_, i) => ({ ...tax, id: `tax${i}`, ratePpm: String(50000 + i * 31) }));
  const state = append({ rules: [price], taxRules });
  for (const n of [2500, 4096]) {
    const quote = kit.evaluateQuote({ ...terms, state, lines: lines(n) });
    const expected = taxRules.map(({ ratePpm }) => {
      const product = BigInt(n) * 333n * BigInt(ratePpm);
      const q = product / 1000000n, r = product % 1000000n;
      return q + BigInt(r > 500000n || (r === 500000n && q % 2n === 1n));
    });
    expect(quote.trace.taxes.map(t => BigInt(t.taxMinor))).toEqual(expected);
    expect(quote.lines.reduce((sum, l) => sum + BigInt(l.taxMinor), 0n)).toBe(expected.reduce((a, b) => a + b));
    expect(quote.lines.length).toBe(n);
  }
});

it("preserves superseded versions up to the new budgets and names the overflowing table", () => {
  const taxRules = Array.from({ length: 512 }, (_, i) => ({ ...tax, id: "county", effectiveFromMs: String(i), ratePpm: String(i) }));
  const state = append({ taxRules, rules: Array.from({ length: 2500 }, (_, i) =>
    ({ ...price, id: `sku-${i % 500}`, effectiveFromMs: String(Math.floor(i / 500)) })) });
  expect(kit.evaluateTax({ ...terms, state, lines: [{ id: "a", dimensions: {}, baseMinor: "1000000" }] }).taxMinor).toBe("10");
  expect(() => append({ taxRules: [{ ...tax, id: "more" }] }, state)).toThrow(expect.objectContaining({
    code: "LimitExceeded", details: { tableId: "list", reason: "taxRules", observed: 513, limit: 512 },
  }));
});

it("locates the one unusable line and keeps one-line and indexed selection equivalent", () => {
  const state = append({ rules: [price] });
  const input = { ...terms, state, lines: lines(1024) };
  input.lines[777].dimensions.sku = "B";
  expect(() => kit.evaluateQuote(input)).toThrow(expect.objectContaining({
    code: "NoRate", details: { tableId: "list", lineId: "L777" },
  }));
  input.lines[777].dimensions.sku = "A";
  input.lines[777].discountMinor = "334";
  expect(() => kit.evaluateQuote(input)).toThrow(expect.objectContaining({
    code: "InvalidLine", details: { tableId: "list", lineId: "L777", ruleId: "item" },
  }));
  const dimensions = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`k${i}`, "v".repeat(100)]));
  const dense = append({ rules: Array.from({ length: 1024 }, (_, i) => ({ ...price, dimensions, id: `r${i}`, priority: i })) });
  const batch = lines(1024).map(l => ({ ...l, dimensions }));
  for (const ls of [batch.slice(0, 1), batch]) {
    const quote = kit.evaluateQuote({ ...terms, state: dense, lines: ls });
    expect(quote.lines.every(x => x.trace.price.id === "r1023")).toBe(true);
  }
});

it("projects only immutable SDK snapshots and verifies detached tables without stale reads", () => {
  const state = append({ id: "other", rules: [price] }, append({ rules: [price] }));
  const input = { ...terms, state, lines: lines(1) };
  expect(kit.evaluateQuote(input).totalMinor).toBe("333");
  expect(Object.isFrozen(state.tables[0].rules[0].price)).toBe(true);
  const detached = structuredClone(state);
  detached.tables[0].rules[0].price.unitRateMinor = "700";
  expect(kit.evaluateQuote({ ...input, state: detached }).totalMinor).toBe("700");
  detached.tables[0].rules[0].price.unitRateMinor = "-700";
  expect(() => kit.evaluateQuote({ ...input, state: detached })).toThrow("InvalidRule");
});
