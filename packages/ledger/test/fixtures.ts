import type { AccountKind, Ctx, Edit, Line, Side } from "@mayotray/ledger";

export const ctx: Ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
export const day = (n: number) => `2026-01-${String(n).padStart(2, "0")}`;
export const account = (id: string, kind: AccountKind, currency = "USD"): Edit => ({
  op: "createAccount", id, kind, currency,
});
export const line = (accountId: string, side: Side, amount: string, currency = "USD"): Line => ({
  accountId, amount, currency, side,
});
export const post = (id: string, date: number, ...lines: Line[]): Extract<Edit, { op: "post" }> => ({
  op: "post", id, date: day(date), lines,
});
export const reverse = (entryId: string, id: string, date: number): Edit => ({ op: "reverse", entryId, id, date: day(date) });

export const received: Edit[] = [
  account("cash", "asset"), account("ar", "asset"), account("interest", "income"), account("capital", "equity"),
  post("principal", 1, line("ar", "debit", "20000"), line("capital", "credit", "20000")),
  post("payment", 17, line("cash", "debit", "10000"), line("ar", "credit", "10000")),
  post("interim", 22, line("ar", "debit", "6"), line("interest", "credit", "6")),
  { op: "closePeriod", through: day(22) },
];

export const returned: Edit[] = [
  reverse("payment", "returned", 23), reverse("interim", "undo-interest", 23),
  post("corrected", 23, line("ar", "debit", "12"), line("interest", "credit", "12")),
];
