import { canonical, HostError, parseCanonical, type Row } from "@mayotray/host";
import { currency, fields, id, metadata, precedence, rateRule, snapshot, taxRule } from "./protocol.js";
import type { RateRule, RateTable, Snapshot, TaxRule, Version } from "./types.js";

function row(relation: string, key: string[], value: unknown): Row {
  return { relation, key: canonical(key), body: canonical(value) };
}
const versionKey = (table: string, rule: Version) => [table, rule.id, rule.effectiveFromMs];

export function toRows({ tables, ...meta }: Snapshot): Row[] {
  const rows = [row("meta", [], meta)];
  for (const { id, currency, selectionPrecedence, rules, taxRules } of tables) {
    rows.push(row("table", [id], { id, currency, ...(selectionPrecedence && { selectionPrecedence }) }));
    for (const r of rules) rows.push(row("rate", versionKey(id, r), r));
    for (const t of taxRules) rows.push(row("tax", versionKey(id, t), t));
  }
  return rows;
}

const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const byVersion = (a: Version, b: Version) => byId(a, b) ||
  (BigInt(a.effectiveFromMs) < BigInt(b.effectiveFromMs) ? -1 : 1);

export function fromRows(rows: readonly Row[]): Snapshot {
  let meta: Omit<Snapshot, "tables"> | undefined;
  const tables = new Map<string, Omit<RateTable, "rules" | "taxRules"> & { rules: RateRule[]; taxRules: TaxRule[] }>();
  const seen = new Set<string>();
  for (const { relation, key, body } of rows) {
    const identity = canonical([relation, key]);
    if (seen.has(identity)) throw new HostError("CorruptHistory");
    seen.add(identity);
    if (relation === "rate" || relation === "tax") continue;
    const value = parseCanonical(body);
    if (relation === "meta" && key === "[]" && metadata(value)) meta = value;
    else if (relation === "table" && fields(value, ["id", "currency"], ["selectionPrecedence"]) && id(value.id) &&
        currency(value.currency) && key === canonical([value.id]) &&
        (value.selectionPrecedence === undefined || precedence(value.selectionPrecedence))) {
      const { id, currency, selectionPrecedence } = value;
      tables.set(id, { id, currency, ...(selectionPrecedence && { selectionPrecedence }), rules: [], taxRules: [] });
    } else throw new HostError("CorruptHistory");
  }
  for (const { relation, key, body } of rows) {
    if (relation !== "rate" && relation !== "tax") continue;
    const parts = parseCanonical(key);
    const table = Array.isArray(parts) && tables.get(parts[0]);
    const value = parseCanonical(body);
    if (table && relation === "rate" && rateRule(value) && key === canonical(versionKey(table.id, value))) table.rules.push(value);
    else if (table && relation === "tax" && taxRule(value) && key === canonical(versionKey(table.id, value))) table.taxRules.push(value);
    else throw new HostError("CorruptHistory");
  }
  for (const table of tables.values()) {
    if (!table.rules.length && !table.taxRules.length) throw new HostError("CorruptHistory");
    table.rules.sort(byVersion);
    table.taxRules.sort(byVersion);
  }
  const result = { ...meta, tables: [...tables.values()].sort(byId) };
  if (!snapshot(result)) throw new HostError("CorruptHistory");
  return result;
}
