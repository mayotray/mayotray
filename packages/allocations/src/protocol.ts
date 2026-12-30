import { EngineError } from "@mayotray/host";
import type { MutationDiff, Posting, Schedule, ScheduleRecord, Snapshot } from "./types.js";

export const engineId = "mayotray.allocations/1";
export const kitId = "mayotray.allocations";

export function check(condition: unknown): asserts condition {
  if (!condition) throw new EngineError("EngineProtocol");
}

type ObjectValue = Record<string, unknown>;
const object = (v: unknown): v is ObjectValue => v !== null && typeof v === "object" && !Array.isArray(v);
export function fields(v: unknown, required: string[], optional: string[] = []): v is ObjectValue {
  return object(v) && required.every(k => Object.hasOwn(v, k)) &&
    Object.keys(v).every(k => required.includes(k) || optional.includes(k));
}

const tx = (v: unknown) => typeof v === "string" && /^(0|[1-9]\d{0,19})$/.test(v) && BigInt(v) < 1n << 64n;
const id = (v: unknown) => typeof v === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(v);
const currency = (v: unknown) => typeof v === "string" && /^[A-Z]{3}$/.test(v);
const exact = (v: unknown): v is string => typeof v === "string" && /^(0|-?[1-9]\d{0,18})$/.test(v) &&
  BigInt.asIntN(64, BigInt(v)) === BigInt(v);
const list = (v: unknown, max: number, predicate: (item: unknown) => boolean) =>
  Array.isArray(v) && v.length <= max && v.every(predicate);

function rate(v: unknown) {
  return fields(v, ["partsPerHundredMillion"]) && exact(v.partsPerHundredMillion) ||
    fields(v, ["microBasisPoints"]) && exact(v.microBasisPoints) ||
    fields(v, ["numerator", "denominator"]) && exact(v.numerator) && exact(v.denominator);
}

function plan(v: unknown) {
  if (!object(v)) return false;
  if (v.method === "amortization") {
    const { loan } = v;
    return fields(v, ["method", "loan"]) &&
      fields(loan, ["principalMinor", "rate"], ["paymentMinor", "fixedFinalPayment", "remeasurePrincipal"]) &&
      exact(loan.principalMinor) && rate(loan.rate) && (!Object.hasOwn(loan, "paymentMinor") || exact(loan.paymentMinor)) &&
      (!Object.hasOwn(loan, "fixedFinalPayment") || typeof loan.fixedFinalPayment === "boolean") &&
      (!Object.hasOwn(loan, "remeasurePrincipal") || typeof loan.remeasurePrincipal === "boolean");
  }
  if (!["largest_remainder", "first_period", "last_period"].some(policy => v.remainderPolicy === policy)) return false;
  if (v.method === "depreciation") {
    const d = v.depreciation;
    return fields(v, ["method", "remainderPolicy", "depreciation"]) &&
      fields(d, ["formula", "costMinor", "salvageMinor"], ["switchToStraightLine", "usefulPeriods", "periodsPerRateStep"]) &&
      exact(d.costMinor) && exact(d.salvageMinor) &&
      ["straight_line", "units_of_production", "double_declining_balance", "sum_of_years_digits"].some(f => d.formula === f) &&
      ["usefulPeriods", "periodsPerRateStep"].every(key => !Object.hasOwn(d, key) || d.formula === "double_declining_balance" &&
        typeof d[key] === "number" && Number.isInteger(d[key]) && d[key] > 0 && d[key] <= 4096) &&
      (!Object.hasOwn(d, "switchToStraightLine") || d.formula === "double_declining_balance" && typeof d.switchToStraightLine === "boolean");
  }
  const keys = ["method", "targetTotalMinor", "remainderPolicy"];
  return exact(v.targetTotalMinor) && (v.method === "exact_day_proration"
    ? fields(v, [...keys, "serviceStartMs", "serviceEndMs"], ["weightMode"]) && exact(v.serviceStartMs) && exact(v.serviceEndMs) &&
      (!Object.hasOwn(v, "weightMode") || v.weightMode === "ms" || v.weightMode === "period_weight")
    : (v.method === "even_periods" || v.method === "weighted_split") && fields(v, keys));
}

const periodKeys = ["periodId", "startMs", "endMs"];
const periodValues = (v: ObjectValue) => id(v.periodId) && exact(v.startMs) && exact(v.endMs) &&
  (!Object.hasOwn(v, "weight") || exact(v.weight));
const period = (v: unknown) => fields(v, periodKeys, ["weight", "periodRate", "scheduledPaymentMinor"]) && periodValues(v) &&
  (!Object.hasOwn(v, "periodRate") || rate(v.periodRate)) &&
  (!Object.hasOwn(v, "scheduledPaymentMinor") || exact(v.scheduledPaymentMinor));
function revision(v: unknown) {
  if (!fields(v, ["periods", "plan", "postedCount"]) || !object(v.plan) || !plan(v.plan)) return false;
  const limit = v.plan.method === "weighted_split" ? 8192 : v.plan.method === "amortization" ? 600 : 4096;
  return Array.isArray(v.periods) && v.periods.length > 0 && list(v.periods, limit, period) &&
    typeof v.postedCount === "number" && Number.isInteger(v.postedCount) && v.postedCount >= 0 && v.postedCount <= v.periods.length;
}

export function record(v: unknown): v is ScheduleRecord {
  if (!fields(v, ["scheduleId", "currency", "revisions"], ["metadata", "termination"])) return false;
  const stop = v.termination;
  return id(v.scheduleId) && currency(v.currency) && Array.isArray(v.revisions) &&
    v.revisions.length > 0 && list(v.revisions, 256, revision) &&
    (!Object.hasOwn(v, "metadata") || object(v.metadata) && Object.keys(v.metadata).length <= 16 &&
      Object.entries(v.metadata).every(([k, value]) => id(k) && typeof value === "string")) &&
    (!Object.hasOwn(v, "termination") || fields(stop, ["targetTotalMinor", "posted"],
      ["catchUpPeriod", "accruedInterestMinor", "forgivenPrincipalMinor"]) &&
      exact(stop.targetTotalMinor) && typeof stop.posted === "boolean" &&
      (!Object.hasOwn(stop, "accruedInterestMinor") || exact(stop.accruedInterestMinor)) &&
      (!Object.hasOwn(stop, "forgivenPrincipalMinor") || exact(stop.forgivenPrincipalMinor)) &&
      (!Object.hasOwn(stop, "catchUpPeriod") || period(stop.catchUpPeriod)));
}

export function metadata(v: unknown): v is Omit<Snapshot, "schedules"> {
  return fields(v, ["engine", "schema", "tx"]) && v.engine === engineId && v.schema === 1 && tx(v.tx);
}

export function snapshot(v: unknown): v is Snapshot {
  if (!fields(v, ["engine", "schema", "tx", "schedules"])) return false;
  const { schedules, ...meta } = v;
  return metadata(meta) && list(schedules, 256, record);
}

export function schedule(v: unknown): v is Schedule {
  if (!fields(v, ["scheduleId", "currency", "periods", "targetTotalMinor", "terminated"]) ||
      !id(v.scheduleId) || !currency(v.currency) || !exact(v.targetTotalMinor) || typeof v.terminated !== "boolean") return false;
  let sum = 0n;
  return list(v.periods, 32768, item => {
    if (!fields(item, [...periodKeys, "amountMinor", "posted"],
      ["weight", "principalMinor", "interestMinor", "endingBalanceMinor", "forgivenPrincipalMinor"]) ||
        !periodValues(item) || !exact(item.amountMinor) || typeof item.posted !== "boolean") return false;
    sum += BigInt(item.amountMinor);
    if (Object.hasOwn(item, "principalMinor")) {
      return item.principalMinor === item.amountMinor && exact(item.interestMinor) && exact(item.endingBalanceMinor) &&
        (!Object.hasOwn(item, "forgivenPrincipalMinor") || exact(item.forgivenPrincipalMinor));
    }
    return !Object.hasOwn(item, "interestMinor") && !Object.hasOwn(item, "endingBalanceMinor") &&
      !Object.hasOwn(item, "forgivenPrincipalMinor");
  }) && String(sum) === v.targetTotalMinor;
}

const line = (v: unknown, side: string) => fields(v, ["amount", "currency", "side"]) && currency(v.currency) &&
  exact(v.amount) && BigInt(v.amount) > 0n && v.side === side;
export function posting(v: unknown): v is Posting {
  if (!fields(v, ["component", "lines", "reversed"]) || typeof v.reversed !== "boolean" ||
      !["allocation", "principal", "interest", "forgiveness"].some(k => v.component === k) ||
      !Array.isArray(v.lines) || v.lines.length !== 2) return false;
  const [a, b] = v.lines;
  return line(a, "debit") && line(b, "credit") && a.amount === b.amount && a.currency === b.currency;
}

function changes(v: unknown, pattern: RegExp, limit: number) {
  return list(v, limit, x => fields(x, ["element"]) && fields(x.element, ["named"]) &&
    fields(x.element.named, ["namespace", "key"]) && x.element.named.namespace === kitId &&
    typeof x.element.named.key === "string" && pattern.test(x.element.named.key));
}

export function diff(v: unknown): v is MutationDiff {
  return fields(v, ["baseTx", "tx", "v", "changedInputs", "recomputedDependents"]) && tx(v.baseTx) && tx(v.tx) && v.v === 1 &&
    changes(v.changedInputs, /^schedule\/[A-Za-z0-9_.-]{1,64}$/, 256) &&
    changes(v.recomputedDependents, /^period\/[A-Za-z0-9_.-]{1,64}\/[A-Za-z0-9_.-]{1,64}$/, 65536);
}
