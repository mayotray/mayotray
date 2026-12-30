import { EngineError } from "@mayotray/host";
import { ENGINE, type Costs, type Event, type MealRule, type MutationDiff, type Snapshot, type Summary } from "./types.js";

export const maxEvents = 16384;

export function check(condition: unknown): asserts condition {
  if (!condition) throw new EngineError("EngineProtocol");
}

export function fields(v: unknown, keys: string[], optional: string[] = []): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) && keys.every(k => Object.hasOwn(v, k)) &&
    Object.keys(v).every(k => keys.includes(k) || optional.includes(k));
}

export const tx = (v: unknown): v is string => typeof v === "string" && /^(?:0|[1-9]\d{0,19})$/.test(v) &&
  BigInt(v) <= 0xffff_ffff_ffff_ffffn;
export const id = (v: unknown) => typeof v === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(v);
export const int = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
const day = (v: unknown) => int(v, -100000000, 100000000);
const optional = (v: unknown, max: number) => v === undefined || int(v, 0, max);
const premium = (v: unknown, max: number) => v === undefined || fields(v, ["thresholdMinutes", "multiplierBps"]) &&
  int(v.thresholdMinutes, 0, max) && int(v.multiplierBps, 10000, 50000);
const mealRule = (v: unknown): v is MealRule => fields(v, ["afterMinutes", "requiredMinutes", "mode"]) &&
  int(v.afterMinutes, 1, 1500) && int(v.requiredMinutes, 1, v.afterMinutes) && (v.mode === "deduct" || v.mode === "flag");

function policy(v: unknown) {
  if (!fields(v, ["weekStartDay"], ["dailyOt", "weeklyOt", "dailyDoubleTime", "defaultBurdenBps", "defaultHourlyRateMinor",
    "holidayMultiplierBps", "mealBreak", "mealBreaks", "regularRateBasis", "pto", "requireApproval", "rounding",
    "seventhDay", "shiftDifferentials"])) return false;
  const { mealBreak: meal, mealBreaks, regularRateBasis, rounding, pto, shiftDifferentials: shifts } = v;
  return int(v.weekStartDay, 0, 6) && premium(v.dailyOt, 1500) && premium(v.dailyDoubleTime, 1500) && premium(v.weeklyOt, 10500) &&
    optional(v.defaultBurdenBps, 100000) && optional(v.defaultHourlyRateMinor, 5000000) &&
    (v.holidayMultiplierBps === undefined || int(v.holidayMultiplierBps, 10000, 50000)) &&
    [v.seventhDay, v.requireApproval].every(b => b === undefined || typeof b === "boolean") &&
    (shifts === undefined || Array.isArray(shifts) && shifts.length <= 32 && shifts.every(s =>
      fields(s, ["shiftTag"], ["addBps", "hourlyAddMinor"]) && id(s.shiftTag) && (s.addBps === undefined) !==
      (s.hourlyAddMinor === undefined) && optional(s.addBps, 10000) && optional(s.hourlyAddMinor, 1000000))) &&
    (rounding === undefined || fields(rounding, ["incrementMinutes", "mode"]) && int(rounding.incrementMinutes, 1, 60) &&
      ["nearest", "floor", "ceil"].some(mode => mode === rounding.mode)) &&
    (regularRateBasis === undefined || regularRateBasis === "entry_rate" || regularRateBasis === "weighted_average") &&
    (meal === undefined || mealRule(meal)) &&
    (mealBreaks === undefined || meal === undefined && Array.isArray(mealBreaks) && int(mealBreaks.length, 1, 16) &&
      mealBreaks.every((m, i) => mealRule(m) && (!i || m.afterMinutes > mealBreaks[i - 1].afterMinutes &&
        m.requiredMinutes > mealBreaks[i - 1].requiredMinutes))) &&
    (pto === undefined || fields(pto, ["maxBalanceMinutes", "carryoverCapMinutes", "allowNegativeMinutes"],
      ["accrualMinutesPerWorkedHour", "grantMinutesPerPeriod"]) && int(pto.maxBalanceMinutes, 0, 1000000) &&
      int(pto.carryoverCapMinutes, 0, pto.maxBalanceMinutes) && int(pto.allowNegativeMinutes, 0, 1000000) &&
      (pto.accrualMinutesPerWorkedHour === undefined) !== (pto.grantMinutesPerPeriod === undefined) &&
      optional(pto.accrualMinutesPerWorkedHour, 60) && optional(pto.grantMinutesPerPeriod, 1000000));
}

export function metadata(v: unknown): v is Omit<Snapshot, "events"> {
  return fields(v, ["engine", "schema", "policy", "tx"]) && v.engine === ENGINE && v.schema === 1 && tx(v.tx) && policy(v.policy);
}

function entry(v: unknown) {
  return fields(v, ["id", "workerId", "costCode", "startMs", "endMs", "workDay", "kind"],
    ["hourlyRateMinor", "burdenBps", "shiftId", "shiftTag", "unpaidBreakMinutes", "metadata"]) &&
    id(v.id) && id(v.workerId) && id(v.costCode) && day(v.workDay) && int(v.startMs, Number.MIN_SAFE_INTEGER) &&
    int(v.endMs, v.startMs + 1) && ["work", "pto", "holiday", "unpaid"].some(k => v.kind === k) &&
    optional(v.hourlyRateMinor, 5000000) && optional(v.burdenBps, 100000) && optional(v.unpaidBreakMinutes, 1500) &&
    (v.shiftId === undefined || id(v.shiftId)) && (v.shiftTag === undefined || id(v.shiftTag)) &&
    (v.metadata === undefined || v.metadata !== null &&
      typeof v.metadata === "object" && !Array.isArray(v.metadata) && Object.keys(v.metadata).length <= 16 &&
      Object.entries(v.metadata).every(([key, val]) => id(key) && typeof val === "string"));
}

export function event(v: unknown): v is Event {
  if (!fields(v, ["action"], ["entry", "entryId", "entryIds", "actor", "reason", "throughDay", "period", "workerId"])) return false;
  switch (v.action) {
    case "recordEntry": return fields(v, ["action", "entry"]) && entry(v.entry);
    case "amendEntry": case "voidEntry": {
      const amend = v.action === "amendEntry";
      return fields(v, ["action", "actor", amend ? "entry" : "entryId", "reason"]) && id(v.actor) &&
        typeof v.reason === "string" && v.reason.trim().length > 0 && (amend ? entry(v.entry) : id(v.entryId));
    }
    case "approveEntry": return fields(v, ["action", "actor", "entryId"]) && id(v.actor) && id(v.entryId);
    case "approveEntries": return fields(v, ["action", "actor", "entryIds"]) && id(v.actor) &&
      Array.isArray(v.entryIds) && int(v.entryIds.length, 1, maxEvents) && v.entryIds.every(id);
    case "lockPeriod": return fields(v, ["action", "actor", "throughDay"]) && id(v.actor) && day(v.throughDay);
    case "grantPeriod": return fields(v, ["action", "workerId", "period"]) && id(v.workerId) &&
      fields(v.period, ["startDay", "endDay"]) && day(v.period.startDay) && day(v.period.endDay);
    case "rollover": return fields(v, ["action", "workerId", "throughDay"]) && id(v.workerId) && day(v.throughDay);
    default: return false;
  }
}

export function snapshot(v: unknown): v is Snapshot {
  if (!v || typeof v !== "object" || !("events" in v)) return false;
  const { events, ...meta } = v;
  return metadata(meta) && Array.isArray(events) && events.length <= maxEvents && events.every(event);
}

function selectors(values: unknown, pattern: RegExp) {
  let previous = "";
  return Array.isArray(values) && values.every(change => {
    if (!fields(change, ["element"]) || !fields(change.element, ["named"]) ||
        !fields(change.element.named, ["key", "namespace"])) return false;
    const { key, namespace } = change.element.named;
    if (namespace !== "mayotray.timesheets" || typeof key !== "string" || key <= previous || !pattern.test(key)) return false;
    previous = key;
    return true;
  });
}

export function diff(v: unknown): v is MutationDiff {
  return fields(v, ["v", "baseTx", "tx", "changedInputs", "recomputedDependents"]) && v.v === 1 &&
    tx(v.baseTx) && tx(v.tx) && BigInt(v.tx) === BigInt(v.baseTx) + 1n &&
    selectors(v.changedInputs, /^(?:lockedThrough|(?:entry|grant|rollover)\/[A-Za-z0-9_.-]{1,64})$/) &&
    selectors(v.recomputedDependents, /^(?:jobCostSummary|worker\/[A-Za-z0-9_.-]{1,64})$/);
}

function totals(values: unknown, key: string) {
  const metrics = ["regularMin", "dailyOtMin", "weeklyOtMin", "doubleTimeMin", "ptoMin", "holidayMin",
    "grossPayMinor", "burdenedCostMinor"];
  return Array.isArray(values) && values.every(v => fields(v, [key, ...metrics]) && id(v[key]) && metrics.every(m => int(v[m])));
}

export function summary(v: unknown): v is Summary {
  return fields(v, ["workers", "flags", "ptoBalances"]) && totals(v.workers, "workerId") &&
    Array.isArray(v.flags) && v.flags.every(f => fields(f, ["workerId", "entryId", "code", "minutes"]) &&
      id(f.workerId) && id(f.entryId) && int(f.minutes, 0, 1500) &&
      ["Unapproved", "MealMissing", "MealDeducted"].some(c => c === f.code)) &&
    Array.isArray(v.ptoBalances) && v.ptoBalances.every(b => fields(b, ["workerId", "openingMin", "openingRemainder",
      "balanceMin", "remainder", "accruedMin", "grantedMin", "usedMin", "forfeitedMin"]) && id(b.workerId) &&
      int(b.openingRemainder, 0, 59) && int(b.remainder, 0, 59) && int(b.openingMin, -1000000, 1000000) &&
      int(b.accruedMin) && int(b.grantedMin) && int(b.usedMin) && int(b.forfeitedMin) &&
      b.balanceMin === b.openingMin + b.accruedMin + b.grantedMin - b.usedMin - b.forfeitedMin);
}

export function costs(v: unknown): v is Costs {
  return fields(v, ["jobs", "movements"]) && totals(v.jobs, "costCode") && Array.isArray(v.movements) &&
    v.movements.every(m => fields(m, ["costCode", "kind", "amount"]) && id(m.costCode) &&
      (m.kind === "burden" || m.kind === "wages") && typeof m.amount === "string" && /^[1-9]\d{0,15}$/.test(m.amount));
}
