import assert from "node:assert/strict";
import { canonical } from "@mayotray/host";
import { createRates } from "@mayotray/rates";
import { loadRatesWasm } from "@mayotray/rates/node";

export function rates(run, save) {
  const kit = createRates({ wasm: loadRatesWasm() });
  const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
  const rule = { id: "part", dimensions: {}, priority: 0, effectiveFromMs: "0", effectiveToMs: "10",
    price: { mode: "flat_unit", unitRateMinor: "100" } };
  const tax = (id, compoundOn) => ({ id, jurisdiction: id, ratePpm: "10000", dimensions: {},
    effectiveFromMs: "0", ...(compoundOn && { compoundOn }) });
  const table = { id: "retail", currency: "USD", rules: [rule],
    taxRules: [tax("state"), tax("county", ["state"]), tax("city", ["county"])] };
  const { state } = kit.apply({ ...kit.init({ ctx }), baseTx: "0", ctx, edits: [{ op: "append", table }] });
  const inspect = run(["inspect", "-"], state);
  assert.deepEqual(inspect.items, [{ id: "retail", currency: "USD", rules: 1, taxRules: 3, compounds: 2 }]);
  const clean = run(["audit", "-"], state);
  assert.equal(clean.counts.taxRules, 3);
  assert.equal(clean.counts.total, 0);
  assert.deepEqual(clean.items, []);
  const invalid = run(["audit", "-"], { ...state, tables: [table, table] }, 2);
  assert.equal(invalid.severity, "error");
  assert.deepEqual(run(["trace", "-", "--target", "rule/retail/part"], state).items[0].rule, state.tables[0].rules[0]);
  assert.equal(run(["trace", "-", "--target", "table/retail", "--limit", "1"], state).omitted, 3);
  run(["trace", "-", "--target", "tax/retail/part"], state, 2);
  const impact = run(["impact", "-", "--target", "tax/retail/state"], state);
  assert.deepEqual(impact.items.map(item => item.key), ["quote/retail", "taxTotal/retail", "tax/retail/county", "tax/retail/city"]);
  assert.deepEqual(run(["impact", "-", "--target", "rule/retail/part"], state).items, [{ key: "quote/retail" }]);
  const request = { tableId: "retail", currency: "USD", asOfMs: "11", rounding: "half_even", taxRounding: "per_line" };
  const line = { id: "order", dimensions: {} };
  const taxQuery = { ...request, lines: [{ ...line, baseMinor: "500" }] };
  const audit = run(["audit", "-", "--query", canonical({ op: "evaluateTax", ...taxQuery })], state);
  assert.deepEqual(audit.items[1], kit.evaluateTax({ state, ...taxQuery }).lines[0]);
  const vat = { ...tax("vat"), ratePpm: "200000" };
  const gross = { ...state, tables: [{ ...table, taxRules: [vat] }] };
  const credit = { ...request, taxInclusive: true, lines: [{ ...line, baseMinor: "-999" }] };
  const refund = run(["audit", "-", "--query", canonical({ op: "evaluateTax", ...credit })], gross);
  assert.equal(refund.items[0].netMinor, "-833");
  assert.equal(refund.items[0].taxMinor, "-166");
  assert.deepEqual(refund.items[1], kit.evaluateTax({ state: gross, ...credit }).lines[0]);
  run(["audit", "-", "--query", canonical({ op: "evaluateTax", ...taxQuery, state })], state, 1);
  const quote = { ...request, lines: [{ ...line, qty: "5", qtyScale: "1" }] };
  const query = canonical({ op: "evaluateQuote", ...quote });
  const noRate = run(["audit", "-", "--query", query], state, 2);
  assert.equal(noRate.summary, "NoRate");
  assert.equal(noRate.items[0].lineId, "order");
  assert.equal(noRate.items[0].tableId, "retail");
  const untimed = { ...quote };
  delete untimed.asOfMs;
  const at = run(["audit", "-", "--query", canonical({ op: "evaluateQuote", ...untimed }), "--time", "9"], state);
  assert.deepEqual(at.items[1], kit.evaluateQuote({ state, ...quote, asOfMs: "9" }).lines[0]);
  const next = { id: "part", dimensions: {}, priority: 0, effectiveFromMs: "10", price: { mode: "flat_unit", unitRateMinor: "120" } };
  const edit = { op: "append", table: { ...table, rules: [next], taxRules: [] } };
  const result = run(["preview", save("rates.json", state), "--set", canonical(edit), "--query", query], "");
  const mutation = kit.apply({ state, baseTx: state.tx, ctx, edits: [edit] });
  assert.deepEqual(result.diff, mutation.diff);
  assert.deepEqual(result.audit.items[1], kit.evaluateQuote({ state: mutation.state, ...quote }).lines[0]);
  const versions = run(["trace", "-", "--target", "rule/retail/part"], mutation.state);
  assert.equal(versions.counts.total, 2);
  assert.deepEqual(versions.items.map(row => row.rule), mutation.state.tables[0].rules);
}
