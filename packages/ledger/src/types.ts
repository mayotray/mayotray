import type { Ctx, Tx } from "@mayotray/host";

export type WasmSource = WebAssembly.Module | BufferSource;
export type MinorUnits = string;
export type AccountKind = "asset" | "liability" | "equity" | "income" | "expense";
export type Side = "debit" | "credit";

export type Account = { id: string; kind: AccountKind; currency: string; archivedAt?: number };
export type Line = { accountId: string; amount: MinorUnits; currency: string; side: Side };
export type Rate = { base: string; quote: string; numerator: MinorUnits; denominator: MinorUnits };
export type Entry = { id: string; date: string; lines: readonly Line[]; rate?: Rate; reverses?: string };
export type PeriodClose = { position: number; through: string };
export type Snapshot = {
  engine: "mayotray.ledger/1";
  schema: 1;
  tx: Tx;
  accounts: readonly Account[];
  closes: readonly PeriodClose[];
  entries: readonly Entry[];
};

export type Edit =
  | ({ op: "createAccount" } & Omit<Account, "archivedAt">)
  | { op: "archiveAccount"; accountId: string }
  | ({ op: "post"; rate?: Rate | null } & Omit<Entry, "rate" | "reverses">)
  | { op: "reverse"; id: string; date: string; entryId: string }
  | { op: "closePeriod"; through: string };

export type InputKey = `account/${string}` | `entry/${string}` | "closedThrough";
export type DependentKey =
  | `balance/${string}` | `reversedBy/${string}` | "trialBalance" | "balanceSheet" | "incomeStatement";
export type Change<K extends string = InputKey | DependentKey> = {
  element: { named: { key: K; namespace: "mayotray.ledger" } };
};
export type MutationDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  changedInputs: readonly Change<InputKey>[];
  recomputedDependents: readonly Change<DependentKey>[];
};
export type Mutation = { state: Snapshot; diff: MutationDiff };

export type Balance = {
  accountId: string;
  balance: MinorUnits;
  credits: MinorUnits;
  currency: string;
  debits: MinorUnits;
  kind: AccountKind;
  normal: Side;
};
export type TrialTotals = { currency: string; debits: MinorUnits; credits: MinorUnits };
export type PositionTotals = {
  currency: string;
  assets: MinorUnits;
  earnings: MinorUnits;
  equity: MinorUnits;
  liabilities: MinorUnits;
};
export type ProfitTotals = {
  currency: string;
  expenses: MinorUnits;
  income: MinorUnits;
  netIncome: MinorUnits;
};
export type Report<T> = { rows: readonly Balance[]; totals: readonly T[]; tx: Tx };
export type Posting = { balance: MinorUnits; delta: MinorUnits; entry: Entry; reversedBy?: string };
export type Explanation = { account: Account; balance: MinorUnits; normal: Side; postings: readonly Posting[]; tx: Tx };

export type StateInput = { state: Snapshot };
export type MutationInput = StateInput & { baseTx: Tx; ctx: Ctx };
export type AsOfQuery = { asOfDate?: string | null };
export type IncomeQuery = { fromDate: string; toDate: string };
export type AccountQuery = { accountId: string };
