import { expect, it } from "vitest";
import { canonical, HostError, run } from "@mayotray/host";
import { createRates, fromRows, RatesError, toRows, type Price, type RateTable } from "@mayotray/rates";
import { loadRatesWasm } from "@mayotray/rates/node";

const module = new WebAssembly.Module(loadRatesWasm());
const kit = createRates({ wasm: module });
const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
const root = kit.init({ ctx });
const dimensions = { zone: "east", item: "storage" };
const metadata = { z: "last", a: "first" };
const rate = { id: "usage", effectiveFromMs: "-1", dimensions, metadata, priority: 1,
  price: { mode: "flat_unit", unitRateMinor: "10" } as const };
const tax = { id: "region", effectiveFromMs: "0", jurisdiction: "state", dimensions, metadata, ratePpm: "82500" };
const table: RateTable = { id: "services", currency: "USD", rules: [rate], taxRules: [tax] };
const state = kit.append({ ...root, ctx, baseTx: "0", table }).state;
const line = { id: "a", dimensions, qty: "10", qtyScale: "1" };
const terms = { state, tableId: table.id, currency: "USD", asOfMs: "0", rounding: "half_even", taxRounding: "per_line" } as const;
const quote = { ...terms, lines: [line] };
const raw = (text: string) => new TextDecoder().decode(run(module, new TextEncoder().encode(text), { initialOutputCapacity: 1 }));

it("sorts caller maps in raw apply and fork replies, including escaped keys", () => {
  const frame = { v: 1, op: "apply", ...root, ctx, baseTx: "0", edits: [{ op: "append", table }] };
  const json = JSON.stringify(frame);
  const encoded = raw(canonical(frame));
  expect(JSON.parse(encoded).ok).toBe(true);
  expect(raw(json)).toBe(encoded);
  expect(raw(json.replaceAll('"zone":', '"\\u007aone":'))).toBe(encoded);
  expect(JSON.parse(raw(json.replace('"zone":', '"\\u007aone":"test","zone":'))).code).toBe("InvalidRequest");
  const fork = { v: 1, op: "fork", state: { ...state, tables: [table] } };
  expect(raw(JSON.stringify(fork))).toBe(canonical({ v: 1, ok: true, value: kit.fork({ state }) }));
});

it("returns typed atomic refusals on stale, replacing and duplicate writes", () => {
  const before = canonical(state);
  const append = () => kit.append({ state, ctx, baseTx: "0", table });
  expect(append).toThrow(RatesError);
  expect(append).toThrow(HostError);
  expect(append).toThrow(expect.objectContaining({ code: "Conflict", details: { headTx: "1" } }));
  expect(() => kit.apply({ state, ctx, baseTx: "1", edits: [
    { op: "append", table: { ...table, id: "second" } }, { op: "append", table },
  ] })).toThrow(expect.objectContaining({ code: "DuplicateVersion" }));
  expect(() => kit.transition({ state, ctx, baseTx: "1", target: root.state })).toThrow("AppendOnly");
  expect(() => kit.append({ state, ctx, baseTx: "1", table: { ...table, currency: "CAD" } })).toThrow("CurrencyMismatch");
  expect(() => kit.evaluateQuote({ ...quote, currency: "CAD" })).toThrow("CurrencyMismatch");
  expect(() => kit.evaluateQuote({ ...quote, tableId: "missing" })).toThrow("UnknownTable");
  expect(canonical(state)).toBe(before);
});

it("rejects unusable brackets, hidden mode parameters and invalid compound references", () => {
  const part = { unitRateMinor: "10" };
  const prices: Price[] = [
    { mode: "cliff_tiers", tiers: [] },
    { mode: "graduated_tiers", tiers: [{ ...part, upToQty: "12" }] },
    { mode: "graduated_tiers", tiers: [{ ...part, upToQty: "2" }, { ...part, upToQty: "2" }, part] },
    { mode: "cliff_tiers", tiers: [part, part] },
    { mode: "percent_bps", rateBps: "-1" }, { mode: "min_max_clamp" },
  ];
  for (const price of prices) {
    expect(() => kit.append({ ...root, ctx, baseTx: "0", table: { ...table, rules: [{ ...rate, price }] } })).toThrow("InvalidRule");
  }
  const extra = { ...rate.price, feeMinor: "1" };
  expect(() => kit.append({ ...root, ctx, baseTx: "0", table: { ...table, rules: [{ ...rate, price: extra }] } })).toThrow("InvalidRule");
  const add = (compoundOn: string[]) => kit.append({ ...root, ctx, baseTx: "0", table: { ...table,
    taxRules: [{ ...tax, effectiveToMs: "10" }, { ...tax, id: "county", compoundOn }] } });
  expect(() => add(["region", "region"])).toThrow("InvalidRule");
  expect(() => add(["missing"])).toThrow("MissingDependency");
  expect(() => add(["county"])).toThrow("TaxCycle");
  expect(() => add(["region"])).toThrow(expect.objectContaining({ code: "MissingDependency",
    details: { tableId: "services", ruleId: "county", dependencyId: "region", asOfMs: "10" } }));
  expect(() => kit.evaluateQuote({ ...quote, asOfMs: "10", state: { ...state, tables: [{ ...table, taxRules: [
    { ...tax, id: "county", compoundOn: ["region"] }, { ...tax, effectiveToMs: "10" },
  ] }] } })).toThrow("MissingDependency");
});

it("refuses malformed decimals, invalid discounts, duplicates and over-budget batches", () => {
  expect(kit.evaluateQuote({ ...terms, lines: [{ ...line, qty: "-1" }] }).totalMinor).toBe("-11");
  for (const patch of [{ qty: "1.1" }, { qty: "-0" }, { qty: "01" }, { qtyScale: "0" }, { qty: "9223372036854775808" },
    { discountMinor: "101" }, { exemptionCertRef: "" }, { exemptionCertRef: "a", exemptionRef: "b" }]) {
    expect(() => kit.evaluateQuote({ ...terms, lines: [{ ...line, ...patch }] })).toThrow(RatesError);
  }
  expect(() => kit.evaluateQuote({ ...terms, lines: [line, line] })).toThrow("InvalidLine");
  expect(() => kit.evaluateQuote({ ...terms, lines: Array(4097).fill(line) })).toThrow(expect.objectContaining({
    code: "LimitExceeded", details: { tableId: "services", reason: "lines", observed: 4097, limit: 4096 },
  }));
  expect(() => kit.evaluateQuote({ ...terms, lines: [{ ...line, exemptionRef: "é".repeat(65) }] })).toThrow(
    expect.objectContaining({ code: "LimitExceeded", details: { tableId: "services", lineId: "a", reason: "certBytes", observed: 130, limit: 128 } }));
  const frame = { v: 1, op: "evaluateQuote", ...quote };
  expect(JSON.parse(raw(canonical({ ...frame, v: 2 }))).code).toBe("UnsupportedVersion");
  expect(JSON.parse(raw(canonical({ ...frame, lines: [{ ...line, qty: 10 }] }))).code).toBe("InvalidRequest");
  expect(kit.evaluateQuote(quote).totalMinor).toBe("108");
});

it("preserves every cent up to i64 max and refuses product, sum and tax overflows", () => {
  const max = "9223372036854775807";
  const { state } = kit.append({ ...root, ctx, baseTx: "0", table: { ...table, rules: [{
    ...rate, price: { mode: "flat_unit", unitRateMinor: max },
  }] } });
  const huge = { ...line, qty: max, qtyScale: max, exemptionRef: "cert" };
  expect(kit.evaluateQuote({ ...terms, state, lines: [huge] }).totalMinor).toBe(max);
  for (const lines of [[{ ...huge, qtyScale: "1" }], [huge, { ...huge, id: "other" }], [{ ...line, qty: "1" }]]) {
    expect(() => kit.evaluateQuote({ ...terms, state, lines })).toThrow("Overflow");
  }
  const taxBase = { id: "tax", dimensions, baseMinor: "8000000000000000000" };
  expect(kit.evaluateTax({ ...terms, state, lines: [taxBase] }).taxMinor).toBe("660000000000000000");
});

it("stores one row per immutable version, orders numeric dates and rejects orphaned or duplicated rows", () => {
  const next = kit.append({ state, ctx, baseTx: "1", table: { ...table,
    rules: ["10", "2", "-20"].map(effectiveFromMs => ({ ...rate, effectiveFromMs })), taxRules: [] } });
  const rows = toRows(next.state);
  expect(rows.length).toBe(7);
  expect(fromRows(rows.toReversed())).toEqual(next.state);
  expect(() => fromRows([...rows, rows[0]!])).toThrow("CorruptHistory");
  expect(() => fromRows(rows.filter(r => r.relation !== "table"))).toThrow("CorruptHistory");
  expect(() => fromRows(rows.map(r => r.relation === "tax" ? { ...r, key: '["wrong"]' } : r))).toThrow("CorruptHistory");
});
