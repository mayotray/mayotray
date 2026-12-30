import type { Ctx, Tx } from "@mayotray/host";

export const ENGINE = "mayotray.timesheets/1";
export type WasmSource = WebAssembly.Module | BufferSource;
export type Period = { startDay: number; endDay: number };
export type Premium = { thresholdMinutes: number; multiplierBps: number };
export type MealRule = { afterMinutes: number; requiredMinutes: number; mode: "flag" | "deduct" };
export type RegularRateBasis = "entry_rate" | "weighted_average";
export type Differential = { shiftTag: string } & (
  | { addBps: number; hourlyAddMinor?: never }
  | { hourlyAddMinor: number; addBps?: never }
);
export type PtoPolicy = { maxBalanceMinutes: number; carryoverCapMinutes: number; allowNegativeMinutes: number } & (
  | { accrualMinutesPerWorkedHour: number; grantMinutesPerPeriod?: never }
  | { grantMinutesPerPeriod: number; accrualMinutesPerWorkedHour?: never }
);
export type LaborPolicy = {
  weekStartDay: number;
  defaultHourlyRateMinor?: number;
  defaultBurdenBps?: number;
  rounding?: { incrementMinutes: number; mode: "nearest" | "floor" | "ceil" };
  mealBreak?: MealRule;
  mealBreaks?: readonly MealRule[];
  regularRateBasis?: RegularRateBasis;
  dailyOt?: Premium;
  dailyDoubleTime?: Premium;
  weeklyOt?: Premium;
  seventhDay?: boolean;
  shiftDifferentials?: readonly Differential[];
  holidayMultiplierBps?: number;
  pto?: PtoPolicy;
  requireApproval?: boolean;
};
export type Entry = {
  id: string;
  workerId: string;
  workDay: number;
  startMs: number;
  endMs: number;
  costCode: string;
  kind: "work" | "pto" | "holiday" | "unpaid";
  hourlyRateMinor?: number;
  burdenBps?: number;
  shiftId?: string;
  shiftTag?: string;
  unpaidBreakMinutes?: number;
  metadata?: Readonly<Record<string, string>>;
};
export type Edit =
  | { op: "recordEntry"; entry: Entry }
  | { op: "amendEntry"; actor: string; entry: Entry; reason: string }
  | { op: "voidEntry"; actor: string; entryId: string; reason: string }
  | { op: "approveEntry"; actor: string; entryId: string }
  | { op: "approveEntries"; actor: string; entryIds: readonly string[] }
  | { op: "lockPeriod"; actor: string; throughDay: number }
  | { op: "grantPeriod"; workerId: string; period: Period }
  | { op: "rollover"; workerId: string; throughDay: number };
type AsEvent<E extends Edit> = E extends Edit ? Omit<E, "op"> & { action: E["op"] } : never;
export type Event = AsEvent<Edit>;
export type Snapshot = {
  engine: typeof ENGINE;
  schema: 1;
  tx: Tx;
  policy: LaborPolicy;
  events: readonly Event[];
};
export type Change = { element: { named: { namespace: "mayotray.timesheets"; key: string } } };
export type MutationDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  changedInputs: Change[];
  recomputedDependents: Change[];
};
export type State = { state: Snapshot };
export type Mutation = State & { diff: MutationDiff };
export type MutationInput = State & { baseTx: Tx; ctx: Ctx };
export type Totals = {
  regularMin: number;
  dailyOtMin: number;
  weeklyOtMin: number;
  doubleTimeMin: number;
  ptoMin: number;
  holidayMin: number;
  grossPayMinor: number;
  burdenedCostMinor: number;
};
export type Balance = {
  workerId: string;
  openingMin: number;
  openingRemainder: number;
  accruedMin: number;
  grantedMin: number;
  usedMin: number;
  forfeitedMin: number;
  balanceMin: number;
  remainder: number;
};
export type Flag = {
  code: "Unapproved" | "MealMissing" | "MealDeducted";
  entryId: string;
  minutes: number;
  workerId: string;
};
export type Summary = {
  workers: (Totals & { workerId: string })[];
  flags: Flag[];
  ptoBalances: Balance[];
};
export type Movement = { costCode: string; kind: "wages" | "burden"; amount: string };
export type Costs = { jobs: (Totals & { costCode: string })[]; movements: Movement[] };
