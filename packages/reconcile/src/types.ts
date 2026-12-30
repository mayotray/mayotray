import type { Ctx, Tx } from "@mayotray/host";

export type WasmSource = WebAssembly.Module | BufferSource;
export type I64 = string;
export type Item = {
  id: string;
  side: "left" | "right";
  dateMs: I64;
  amountMinor: I64;
  currency: string;
  ref?: string;
  counterparty?: string;
  memo?: string;
  metadata?: Readonly<Record<string, string>>;
};
export type Balance = { item: Item; openAmountMinor: I64 };
export type Allocation = { itemId: string; amountMinor: I64 };
export type VarianceKind = "fee" | "fx" | "rounding" | "write_off" | "tax" | "other";
export type Variance = { kind: VarianceKind; amountMinor: I64; reason: string };
export type ClearingGroup = {
  id: string;
  leftAllocations: readonly Allocation[];
  rightAllocations: readonly Allocation[];
  variances: readonly Variance[];
  ruleId?: string;
  sameSideCancellation?: boolean;
};
type Tolerance = {
  matchCounterparty?: boolean;
  maxVarianceMinor?: I64;
  varianceKind?: VarianceKind;
};
export type Rule = { id: string } & (
  | { kind: "exact_ref_amount" }
  | (Tolerance & { kind: "tolerance_1_to_1"; maxDateWindowMs: I64 })
  | (Tolerance & {
    kind: "subset_sum_1_to_n" | "n_to_1";
    allowMixedSign?: boolean;
    maxDateWindowMs?: I64;
    maxGroupSize?: number;
    maxCandidates?: number;
    maxSteps?: number;
  })
);
export type AmbiguousCandidate = { code: "AmbiguousCandidate"; ruleId: string; competingIds: readonly string[] };
export type Matches = { exceptions: readonly AmbiguousCandidate[]; proposals: readonly ClearingGroup[] };
export type Period = { currency?: string; cutoffMs: I64; statementStartMinor: I64; statementEndMinor: I64 };
export type Outstanding = { itemId: string; openAmountMinor: I64 };
export type Certificate = {
  balanced: boolean;
  currency: string;
  period: Required<Period>;
  clearedLeftMinor: I64;
  exceptions: readonly Outstanding[];
  inTransit: readonly Outstanding[];
  varianceTotals: Record<VarianceKind, I64>;
};
export type Event =
  | { action: "clear"; group: ClearingGroup }
  | { action: "unmatch"; clearingId: string }
  | { action: "closePeriod"; certificate: Certificate };
export type Snapshot = {
  engine: "mayotray.reconcile/1";
  schema: 1;
  tx: Tx;
  items: readonly Balance[];
  events: readonly Event[];
};
export type Edit =
  | { op: "addItems"; items: readonly Item[] }
  | { op: "clear"; group: ClearingGroup }
  | { op: "unmatch"; clearingId: string }
  | { op: "autoMatch"; rules: readonly Rule[] }
  | { op: "closePeriod"; period: Period };
export type Line = { accountId: string; amount: I64; currency: string; side: "debit" | "credit" };
export type Posting = { clearingId: string; kind: VarianceKind; lines: readonly [Line, Line]; reason: string };
export type Change = { element: { named: { namespace: "mayotray.reconcile"; key: string } } };
export type MutationDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  changedInputs: readonly Change[];
  recomputedDependents: readonly Change[];
  exceptions: readonly AmbiguousCandidate[];
};
export type Mutation = { state: Snapshot; diff: MutationDiff };
export type StateInput = { state: Snapshot };
export type MutationInput = StateInput & { baseTx: Tx; ctx: Ctx };
