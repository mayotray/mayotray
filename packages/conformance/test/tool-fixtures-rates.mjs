import { HostError } from "@mayotray/host";
import { createRates } from "@mayotray/rates";
import { loadRatesWasm } from "@mayotray/rates/node";
import { durableFixtures } from "./durable-fixtures.mjs";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const evaluation = { tableId: "retail", asOfMs: "1", currency: "USD", rounding: "half_even", taxRounding: "per_line" };
const page = (state, rows, { limit, skip }) => {
  const items = rows.slice(skip, skip + limit);
  return { tx: state.tx, items, total: rows.length, omitted: rows.length - items.length };
};
function fixture(fields, run) {
  return () => {
    const kit = createRates({ wasm: loadRatesWasm() });
    const { state } = kit.apply({ ...kit.init({ ctx }), ctx, baseTx: "0", edits: durableFixtures.rates.edits() });
    const input = { source: { kind: "snapshot", snapshot: state }, limit: 8, skip: 0, ...fields };
    return [{ input, output: run(kit, state, input) }];
  };
}
function audit(kit, state, input) {
  const findings = [];
  try {
    kit.validate({ state });
  } catch (error) {
    if (!(error instanceof HostError)) throw error;
    findings.push({ code: error.code });
  }
  return { ...page(state, findings, input), clean: !findings.length };
}
const evaluate = (op, request) => fixture(request, (kit, state, input) => {
  const { lines, ...result } = kit[op]({ state, ...request });
  const { items, ...paging } = page(state, lines, input);
  return { ...result, ...paging, lines: items };
});

export const fixtures = {
  "mayotray.rates.inspect": fixture({}, (kit, state, input) => {
    kit.validate({ state });
    return page(state, state.tables.map(({ id, currency, rules, taxRules }) => ({
      id, currency, rules: rules.length, taxRules: taxRules.length,
      compounds: taxRules.reduce((n, tax) => n + (tax.compoundOn?.length ?? 0), 0),
    })), input);
  }),
  "mayotray.rates.audit": fixture({}, audit),
  "mayotray.rates.trace": fixture({ target: "table/retail" }, (_, state, input) => {
    const table = state.tables.find(t => `table/${t.id}` === input.target);
    return page(state, [
      ...table.rules.map(rule => ({ key: `rule/${table.id}/${rule.id}`, rule })),
      ...table.taxRules.map(rule => ({ key: `tax/${table.id}/${rule.id}`, rule })),
    ], input);
  }),
  "mayotray.rates.impact": fixture({ target: "tax/retail/base" }, (_, state, input) => {
    const [, tableId, id] = input.target.split("/");
    const table = state.tables.find(t => t.id === tableId);
    const dependents = table.taxRules.filter(t => t.compoundOn?.includes(id));
    return page(state, [{ key: `quote/${tableId}` }, { key: `taxTotal/${tableId}` },
      ...dependents.map(t => ({ key: `tax/${tableId}/${t.id}` }))], input);
  }),
  "mayotray.rates.preview": fixture({ ctx, edits: [{ op: "append", table: {
    id: "retail", currency: "USD", taxRules: [], rules: [{ id: "delivery", effectiveFromMs: "1",
      dimensions: { sku: "delivery" }, priority: 0, price: { mode: "fixed_fee", feeMinor: "250" } }],
  } }] }, (kit, state, input) => {
    const next = kit.apply({ state, baseTx: state.tx, ctx: input.ctx, edits: input.edits });
    return { diff: next.diff, audit: audit(kit, next.state, input) };
  }),
  "mayotray.rates.evaluateQuote": evaluate("evaluateQuote", { ...evaluation,
    lines: [{ id: "order", dimensions: { sku: "bolt" }, qty: "12", qtyScale: "1", discountMinor: "3" }] }),
  "mayotray.rates.evaluateTax": evaluate("evaluateTax", { ...evaluation, taxRounding: "document_aggregate",
    lines: [{ id: "goods", dimensions: { taxCategory: "food" }, baseMinor: "999" },
      { id: "parts", dimensions: { sku: "bolt" }, baseMinor: "395" }] }),
};
