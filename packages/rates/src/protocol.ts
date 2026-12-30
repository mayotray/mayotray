import { EngineError } from "@mayotray/host";
import type { MutationDiff, Quote, RateRule, Result, Snapshot, Tax, TaxRule } from "./types.js";

export const engineId = "mayotray.rates/1";
export const kitId = "mayotray.rates";

export function check(condition: unknown): asserts condition {
  if (!condition) throw new EngineError("EngineProtocol");
}

type Obj = Record<string, unknown>;
const object = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
export function fields(v: unknown, required: string[], optional: string[] = []): v is Obj {
  return object(v) && required.every(k => Object.hasOwn(v, k)) &&
    Object.keys(v).every(k => required.includes(k) || optional.includes(k));
}

export const tx = (v: unknown): v is string => typeof v === "string" && /^(0|[1-9]\d{0,19})$/.test(v) && BigInt(v) < 1n << 64n;
export const id = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(v);
export const currency = (v: unknown): v is string => typeof v === "string" && /^[A-Z]{3}$/.test(v);
const i64 = (v: unknown): v is string => typeof v === "string" && /^(0|-?[1-9]\d{0,18})$/.test(v) &&
  BigInt.asIntN(64, BigInt(v)) === BigInt(v);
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
  return fields(v, [...common, "jurisdiction", "rateMicroBps"], [...optional, "compoundOn", "exemptCategories", "taxableBaseCapMinor"]) &&
    rule(v) && id(v.jurisdiction) && amount(v.rateMicroBps) && (v.taxableBaseCapMinor === undefined || amount(v.taxableBaseCapMinor)) &&
    (v.compoundOn === undefined || list(v.compoundOn, 64, id)) &&
    (v.exemptCategories === undefined || list(v.exemptCategories, 64, x => typeof x === "string"));
}

export function metadata(v: unknown): v is Omit<Snapshot, "tables"> {
  return fields(v, ["engine", "schema", "tx"]) && v.engine === engineId && v.schema === 1 && tx(v.tx);
}
export function snapshot(v: unknown): v is Snapshot {
  if (!fields(v, ["engine", "schema", "tx", "tables"])) return false;
  const { tables, ...meta } = v;
  return metadata(meta) && list(tables, 64, t => fields(t, ["currency", "id", "rules", "taxRules"]) &&
    currency(t.currency) && id(t.id) && list(t.rules, 1024, rateRule) && list(t.taxRules, 64, taxRule));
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
function balanced(v: Obj) {
  return amount(v.subtotalMinor) && amount(v.discountMinor) && amount(v.taxMinor) && amount(v.totalMinor) &&
    BigInt(v.subtotalMinor) - BigInt(v.discountMinor) + BigInt(v.taxMinor) === BigInt(v.totalMinor);
}
function priceTrace(v: unknown) {
  return fields(v, ["id", "effectiveFromMs", "mode", "priority", "specificity", "denominator", "remainder",
    "roundedMinor", "slices"], ["effectiveToMs"]) && version(v) && priority(v.priority) && priority(v.specificity) &&
    [...Object.keys(rates), "graduated_tiers", "cliff_tiers", "min_max_clamp"].some(mode => mode === v.mode) &&
    amount(v.denominator) && v.denominator !== "0" && amount(v.remainder) && amount(v.roundedMinor) &&
    list(v.slices, 32, s => fields(s, ["qty", "remainder", "tier", "unitRateMinor"]) && amount(s.qty) &&
      amount(s.remainder) && priority(s.tier) && amount(s.unitRateMinor));
}
function taxTrace(v: unknown, detail: boolean) {
  const required = ["id", "effectiveFromMs", "jurisdiction", "remainder", "taxMinor"];
  const extra = ["rateMicroBps", "taxableBaseMinor", "compoundedMinor"];
  return fields(v, detail ? [...required, ...extra] : required,
    detail ? ["effectiveToMs", "exemptionCertRef", "exemptCategory"] : ["effectiveToMs"]) &&
    version(v) && id(v.jurisdiction) && amount(v.remainder) && amount(v.taxMinor) &&
    (!detail || extra.every(k => amount(v[k])) && [v.exemptionCertRef, v.exemptCategory].every(x => x === undefined || typeof x === "string"));
}
export function result(v: unknown, input: Quote | Tax, pricing: boolean): v is Result {
  if (!fields(v, [...totals, "lines", "jurisdictions", "trace"]) || !balanced(v)) return false;
  const { trace, lines } = v;
  return fields(trace, ["tableId", "asOfMs", "currency", "rounding", "taxRounding", "taxes"]) &&
    trace.tableId === input.tableId && trace.asOfMs === input.asOfMs && trace.currency === input.currency &&
    trace.rounding === input.rounding && trace.taxRounding === input.taxRounding &&
    list(trace.taxes, 64, x => taxTrace(x, false)) && Array.isArray(lines) && lines.length === input.lines.length &&
    list(lines, 1024, (x, i) => fields(x, [...totals, "id", "trace"]) && x.id === input.lines[i]?.id && balanced(x) &&
      fields(x.trace, pricing ? ["price", "taxes"] : ["taxes"]) && (!pricing || priceTrace(x.trace.price)) &&
      list(x.trace.taxes, 64, t => taxTrace(t, true))) &&
    list(v.jurisdictions, 64, j => fields(j, ["jurisdiction", "taxMinor"]) && id(j.jurisdiction) && amount(j.taxMinor));
}
