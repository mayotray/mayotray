import { createRates, ratesWasmUrl, type Edit, type Quote, type Snapshot, type Tax } from "@mayotray/rates";
import { contextAt, digest, json, preview, requireDomain, requireInput, wasm, type Options, type Report } from "./contract.js";

export function rates(state: Snapshot, args: Options): Report {
  const kit = createRates({ wasm: wasm(ratesWasmUrl) });
  function audit(state: Snapshot): Report {
    kit.validate({ state });
    const tables = state.tables.map(({ id, currency, rules, taxRules }) => ({
      id, currency, rules: rules.length, taxRules: taxRules.length,
      compounds: taxRules.reduce((n, tax) => n + (tax.compoundOn?.length ?? 0), 0),
    }));
    const counts = { tables: tables.length, rules: tables.reduce((n, t) => n + t.rules, 0),
      taxRules: tables.reduce((n, t) => n + t.taxRules, 0), compounds: tables.reduce((n, t) => n + t.compounds, 0) };
    const base = { summary: `rates · tx ${state.tx}`, digest: digest(state), counts };
    if (!args.query) return args.verb === "inspect" ? { ...base, items: tables } : base;
    const { op, ...query } = json(args.query);
    requireInput((op === "evaluateQuote" || op === "evaluateTax") && !Object.hasOwn(query, "state"),
      "Expected --query with op evaluateQuote or evaluateTax and no state");
    if (!Object.hasOwn(query, "asOfMs") && args.time !== undefined) query.asOfMs = String(args.time);
    const { lines, ...totals } = op === "evaluateQuote"
      ? kit.evaluateQuote({ ...query as Quote, state }) : kit.evaluateTax({ ...query as Tax, state });
    return { ...base, items: [totals, ...lines], counts: { ...counts, lines: lines.length } };
  }
  if (args.verb === "inspect" || args.verb === "audit") return audit(state);
  if (args.verb === "preview") {
    const { state: next, diff } = kit.apply({ state, baseTx: state.tx, ctx: contextAt(args.time), edits: [json(args.set!) as Edit] });
    return preview(state, diff, () => audit(next));
  }
  kit.validate({ state });
  const [kind, tableId, id, extra] = args.target!.split("/");
  requireInput(tableId && extra === undefined && (kind === "table" && id === undefined ||
    (kind === "rule" || kind === "tax") && id), "Expected table/TABLE, rule/TABLE/ID or tax/TABLE/ID");
  const table = state.tables.find(t => t.id === tableId);
  requireDomain(table, "Unknown rate table");
  const versions = [
    ...table.rules.map(rule => ({ key: `rule/${tableId}/${rule.id}`, rule })),
    ...table.taxRules.map(rule => ({ key: `tax/${tableId}/${rule.id}`, rule })),
  ].filter(row => kind === "table" || row.key === args.target);
  requireDomain(versions.length, "Unknown rate or tax rule");
  const base = { summary: `rates · ${args.target} · ${table.currency} · all versions`, digest: digest(state) };
  if (args.verb === "trace") return { ...base, items: versions };
  const items = [{ key: `quote/${tableId}` }];
  if (kind !== "rule") items.push({ key: `taxTotal/${tableId}` });
  if (kind === "tax") {
    const affected = new Set([id!]);
    for (const source of affected) {
      for (const tax of table.taxRules) if (tax.compoundOn?.includes(source)) affected.add(tax.id);
    }
    affected.delete(id!);
    for (const tax of affected) items.push({ key: `tax/${tableId}/${tax}` });
  }
  return { ...base, items };
}
