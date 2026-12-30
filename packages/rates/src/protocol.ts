import { EngineError } from "@mayotray/host";
import type { MutationDiff, Quote, RateRule, Result, SelectionPrecedence, Snapshot, Tax, TaxRule } from "./types.js";

export const engineId = "mayotray.rates/1";
export const kitId = "mayotray.rates";

export function check(condition: unknown): asserts condition {
  if (!condition) throw new EngineError("EngineProtocol");
}

type Obj = Record<string, unknown>;
const object = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
export function fields(v: unknown, required: string[], optional: string[] = []): v is Obj {
  if (!object(v)) return false;
  let count = required.length;
  for (const key of required) if (!Object.hasOwn(v, key)) return false;
  for (const key of optional) if (Object.hasOwn(v, key)) count++;
  return Object.keys(v).length === count;
}

export const tx = (v: unknown): v is string => typeof v === "string" && /^(0|[1-9]\d{0,19})$/.test(v) && BigInt(v) < 1n << 64n;
export const id = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(v);
export const currency = (v: unknown): v is string => typeof v === "string" && /^[A-Z]{3}$/.test(v);
export const i64 = (v: unknown): v is string => typeof v === "string" && /^(0|-?[1-9]\d{0,18})$/.test(v) &&
  (v.length < 19 || (v[0] === "-" ? v.length === 19 || v <= "-9223372036854775808" : v <= "9223372036854775807"));
export const precedence = (v: unknown): v is SelectionPrecedence => v === "specificity_first" || v === "priority_first";
const amount = (v: unknown): v is string => i64(v) && !v.startsWith("-");
const priority = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= -2147483648 && v <= 2147483647;
const list = (v: unknown, max: number, item: (x: unknown, i: number) => boolean) =>
  Array.isArray(v) && v.length <= max && v.every(item);
const map = (v: unknown) => object(v) && Object.keys(v).length <= 16 &&
  Object.entries(v).every(([k, x]) => id(k) && typeof x === "string");
const version = (v: Obj) => id(v.id) && i64(v.effectiveFromMs) && (v.effectiveToMs === undefined ||
  i64(v.effectiveToMs) && BigInt(v.effectiveToMs) > BigInt(v.effectiveFromMs));
const rule = (v: Obj) => version(v) && map(v.dimensions) && (v.metadata === undefined || map(v.metadata));
const common = ["id", "dimensions", "effectiveFromMs"];
const optional = ["effectiveToMs", "metadata"];
const rates = { flat_unit: "unitRateMinor", fixed_fee: "feeMinor", percent_bps: "rateBps" } as const;
function price(v: unknown) {
  if (!object(v)) return false;
  if (v.mode === "min_max_clamp") return fields(v, ["mode"]);
  if (v.mode === "graduated_tiers" || v.mode === "cliff_tiers") {
    const tiers = v.tiers;
    return fields(v, ["mode", "tiers"]) && Array.isArray(tiers) && tiers.length > 0 && list(tiers, 32, (tier, i) =>
      fields(tier, ["unitRateMinor"], ["upToQty"]) && amount(tier.unitRateMinor) &&
      (i + 1 === tiers.length ? tier.upToQty === undefined : amount(tier.upToQty) && tier.upToQty !== "0"));
  }
  return Object.entries(rates).some(([mode, name]) => v.mode === mode && fields(v, ["mode", name]) && amount(v[name]));
}

export function rateRule(v: unknown): v is RateRule {
  return fields(v, [...common, "priority", "price"], [...optional, "minMinor", "maxMinor"]) && rule(v) &&
    priority(v.priority) && price(v.price) && [v.minMinor, v.maxMinor].every(x => x === undefined || amount(x));
}
export function taxRule(v: unknown): v is TaxRule {
  return fields(v, [...common, "jurisdiction", "ratePpm"], [...optional, "compoundOn", "exemptCategories",
    "taxableBaseCapMinor", "taxableBaseCapScope", "taxableBaseFloorMinor"]) &&
    rule(v) && id(v.jurisdiction) && amount(v.ratePpm) &&
    [v.taxableBaseCapMinor, v.taxableBaseFloorMinor].every(x => x === undefined || amount(x)) &&
    (v.taxableBaseCapScope === undefined || v.taxableBaseCapScope === "line" || v.taxableBaseCapScope === "unit") &&
    (v.compoundOn === undefined || list(v.compoundOn, 64, id)) &&
    (v.exemptCategories === undefined || list(v.exemptCategories, 64, x => typeof x === "string"));
}

export function metadata(v: unknown): v is Omit<Snapshot, "tables"> {
  return fields(v, ["engine", "schema", "tx"]) && v.engine === engineId && v.schema === 1 && tx(v.tx);
}
export function snapshot(v: unknown): v is Snapshot {
  if (!fields(v, ["engine", "schema", "tx", "tables"])) return false;
  const { tables, ...meta } = v;
  return metadata(meta) && list(tables, 64, t => fields(t, ["currency", "id", "rules", "taxRules"], ["selectionPrecedence"]) &&
    (t.selectionPrecedence === undefined || precedence(t.selectionPrecedence)) &&
    currency(t.currency) && id(t.id) && list(t.rules, 4096, rateRule) && list(t.taxRules, 512, taxRule));
}

function changes(v: unknown, pattern: RegExp): v is unknown[] {
  return list(v, 4096, x => fields(x, ["element"]) && fields(x.element, ["named"]) &&
    fields(x.element.named, ["namespace", "key"]) && x.element.named.namespace === kitId &&
    typeof x.element.named.key === "string" && pattern.test(x.element.named.key));
}
export function diff(v: unknown): v is MutationDiff {
  return fields(v, ["v", "baseTx", "tx", "changedInputs", "recomputedDependents"]) && v.v === 1 &&
    tx(v.baseTx) && tx(v.tx) && BigInt(v.tx) === BigInt(v.baseTx) + 1n &&
    changes(v.changedInputs, /^(?:table|(?:rule|tax)\/[A-Za-z0-9_.-]{1,64})\/[A-Za-z0-9_.-]{1,64}$/) &&
    changes(v.recomputedDependents, /^(?:quote|taxTotal)\/[A-Za-z0-9_.-]{1,64}$/) &&
    v.changedInputs.length + v.recomputedDependents.length <= 4096;
}

const totals = ["subtotalMinor", "discountMinor", "taxMinor", "totalMinor"];
function balanced(v: Obj, inclusive: boolean) {
  if (!i64(v.subtotalMinor) || !i64(v.discountMinor) || !i64(v.taxMinor) || !i64(v.totalMinor)) return false;
  const net = BigInt(v.subtotalMinor) - BigInt(v.discountMinor);
  return (!inclusive || String(net) === v.netMinor) && net + BigInt(v.taxMinor) === BigInt(v.totalMinor);
}
const priceModes = new Set<string>([...Object.keys(rates), "graduated_tiers", "cliff_tiers", "min_max_clamp"]);
function priceTrace(v: unknown) {
  return fields(v, ["id", "effectiveFromMs", "mode", "priority", "specificity", "denominator", "remainder",
    "roundedMinor", "slices"], ["effectiveToMs"]) && version(v) && priority(v.priority) && priority(v.specificity) &&
    typeof v.mode === "string" && priceModes.has(v.mode) &&
    amount(v.denominator) && v.denominator !== "0" && i64(v.remainder) && i64(v.roundedMinor) &&
    list(v.slices, 32, s => fields(s, ["qty", "remainder", "tier", "unitRateMinor"]) && i64(s.qty) &&
      i64(s.remainder) && priority(s.tier) && amount(s.unitRateMinor));
}
const taxSummary = ["id", "effectiveFromMs", "jurisdiction", "remainder", "taxMinor"];
const taxDetail = [...taxSummary, "ratePpm", "taxableBaseMinor", "compoundedMinor"];
const taxOptions = ["effectiveToMs", "exemptionCertRef", "exemptCategory"];
function taxTrace(v: unknown, detail: boolean, inclusive: boolean) {
  const required = detail ? taxDetail : taxSummary;
  return fields(v, inclusive ? [...required, "denominator"] : required, detail ? taxOptions : ["effectiveToMs"]) &&
    version(v) && id(v.jurisdiction) && i64(v.remainder) && i64(v.taxMinor) &&
    (!inclusive || amount(v.denominator) && v.denominator !== "0") &&
    (!detail || amount(v.ratePpm) && i64(v.taxableBaseMinor) && i64(v.compoundedMinor) &&
      [v.exemptionCertRef, v.exemptCategory].every(x => x === undefined || typeof x === "string"));
}
export function result(v: unknown, input: (Quote | Tax) & { state: Snapshot }, pricing: boolean): v is Result {
  const inclusive = input.taxInclusive === true;
  const amounts = inclusive ? [...totals, "netMinor"] : totals;
  const lineFields = [...amounts, "id", "trace"];
  const policy = pricing ? (input as Quote).selectionPrecedence ??
    input.state.tables.find(t => t.id === input.tableId)?.selectionPrecedence : undefined;
  if (!fields(v, [...amounts, "lines", "jurisdictions", "trace"]) || !balanced(v, inclusive)) return false;
  const { trace, lines } = v;
  return fields(trace, ["tableId", "asOfMs", "currency", "rounding", "taxRounding", "taxes"], ["taxInclusive", "selectionPrecedence"]) &&
    trace.taxInclusive === (inclusive || undefined) && trace.selectionPrecedence === policy &&
    trace.tableId === input.tableId && trace.asOfMs === input.asOfMs && trace.currency === input.currency &&
    trace.rounding === input.rounding && trace.taxRounding === input.taxRounding &&
    list(trace.taxes, 512, x => taxTrace(x, false, inclusive)) && Array.isArray(lines) && lines.length === input.lines.length &&
    list(lines, 4096, (x, i) => fields(x, lineFields) && x.id === input.lines[i]?.id && balanced(x, inclusive) &&
      fields(x.trace, pricing ? ["price", "taxes"] : ["taxes"]) && (!pricing || priceTrace(x.trace.price)) &&
      list(x.trace.taxes, 512, t => taxTrace(t, true, inclusive))) &&
    list(v.jurisdictions, 512, j => fields(j, ["jurisdiction", "taxMinor"]) && id(j.jurisdiction) && i64(j.taxMinor));
}
