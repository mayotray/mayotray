import type { Ctx, Tx } from "@mayotray/host";

export type WasmSource = WebAssembly.Module | BufferSource;
export type I64 = string;
export type Policy = "first_period" | "last_period" | "largest_remainder";
export type Period = {
  periodId: string; startMs: I64; endMs: I64; weight?: I64;
  periodRate?: Rate; scheduledPaymentMinor?: I64;
};
export type Depreciation = { costMinor: I64; salvageMinor: I64 } & (
  | { formula: "straight_line" | "sum_of_years_digits" | "units_of_production" }
  | { formula: "double_declining_balance"; switchToStraightLine?: boolean; usefulPeriods?: number; periodsPerRateStep?: number }
);
export type Rate = { numerator: I64; denominator: I64 } | { partsPerHundredMillion: I64 } | { microBasisPoints: I64 };
export type Loan = {
  principalMinor: I64; rate: Rate; paymentMinor?: I64; fixedFinalPayment?: boolean; remeasurePrincipal?: boolean;
};
export type Plan =
  | { method: "even_periods" | "weighted_split"; remainderPolicy: Policy; targetTotalMinor: I64 }
  | { method: "exact_day_proration"; remainderPolicy: Policy; targetTotalMinor: I64; serviceStartMs: I64; serviceEndMs: I64;
      weightMode?: "ms" | "period_weight" }
  | { method: "depreciation"; remainderPolicy: Policy; depreciation: Depreciation }
  | { method: "amortization"; loan: Loan };
export type Revision = { periods: readonly Period[]; plan: Plan; postedCount: number };
export type Termination = {
  targetTotalMinor: I64; catchUpPeriod?: Period; posted: boolean;
  accruedInterestMinor?: I64; forgivenPrincipalMinor?: I64;
};
export type ScheduleRecord = {
  scheduleId: string;
  currency: string;
  metadata?: Readonly<Record<string, string>>;
  revisions: readonly Revision[];
  termination?: Termination;
};
export type Snapshot = {
  engine: "mayotray.allocations/1";
  schedules: readonly ScheduleRecord[];
  schema: 1;
  tx: Tx;
};
export type ScheduleInput = Omit<ScheduleRecord, "revisions" | "termination"> & Omit<Revision, "postedCount">;
export type Edit =
  | ({ op: "createSchedule" } & ScheduleInput)
  | { op: "markPosted"; scheduleId: string; periodId: string }
  | ({ op: "modifySchedule"; scheduleId: string; effectiveMs?: I64 } & Omit<Revision, "postedCount">)
  | ({ op: "terminateEarly"; scheduleId: string } & Omit<Termination, "posted">);
export type Allocation = Omit<Period, "periodRate" | "scheduledPaymentMinor"> & {
  posted: boolean;
  amountMinor: I64;
  principalMinor?: I64;
  interestMinor?: I64;
  endingBalanceMinor?: I64;
  forgivenPrincipalMinor?: I64;
};
export type Schedule = {
  scheduleId: string;
  currency: string;
  targetTotalMinor: I64;
  terminated: boolean;
  periods: readonly Allocation[];
};
export type Line = { side: "debit" | "credit"; currency: string; amount: I64 };
export type Posting = { component: "allocation" | "principal" | "interest" | "forgiveness"; lines: readonly [Line, Line]; reversed: boolean };
export type Change = { element: { named: { namespace: "mayotray.allocations"; key: string } } };
export type MutationDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  changedInputs: readonly Change[];
  recomputedDependents: readonly Change[];
};
export type Mutation = { state: Snapshot; diff: MutationDiff };
export type StateInput = { state: Snapshot };
export type MutationInput = StateInput & { baseTx: Tx; ctx: Ctx };
