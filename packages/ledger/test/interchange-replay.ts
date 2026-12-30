import { createLedger } from "@mayotray/ledger";
import type { Edit, WasmSource } from "@mayotray/ledger";
import { exportBeancount, importBeancount } from "@mayotray/ledger/beancount";
import { exportIif, importIif } from "@mayotray/ledger/iif";

const fixture: Edit[] = [
  { op: "createAccount", id: "cash", kind: "asset", currency: "USD" },
  { op: "createAccount", id: "sales", kind: "income", currency: "USD" },
  { op: "createAccount", id: "cash.pet_till", kind: "asset", currency: "USD" },
  { op: "createAccount", id: "due", kind: "liability", currency: "USD" },
  { op: "createAccount", id: "bank", kind: "asset", currency: "JPY" },
  { op: "createAccount", id: "owner", kind: "equity", currency: "JPY" },
  { op: "createAccount", id: "cost", kind: "expense", currency: "KWD" },
  { op: "createAccount", id: "payable", kind: "liability", currency: "KWD" },
  { op: "post", id: "sale", date: "2026-01-01", lines: [
    { accountId: "cash", amount: "12550", currency: "USD", side: "debit" },
    { accountId: "sales", amount: "12550", currency: "USD", side: "credit" },
  ] },
  { op: "post", id: "fx", date: "2026-02-14", lines: [
    { accountId: "bank", amount: "150", currency: "JPY", side: "debit" },
    { accountId: "owner", amount: "150", currency: "JPY", side: "credit" },
    { accountId: "cash.pet_till", amount: "99", currency: "USD", side: "debit" },
    { accountId: "cash", amount: "1", currency: "USD", side: "debit" },
    { accountId: "due", amount: "100", currency: "USD", side: "credit" },
  ], rate: { base: "USD", quote: "JPY", numerator: "3", denominator: "2" } },
  { op: "archiveAccount", accountId: "due" },
  { op: "reverse", entryId: "fx", id: "fx-undo", date: "2026-02-15" },
  { op: "post", id: "bulk", date: "2026-01-31", lines: [
    { accountId: "cost", amount: "9223372036854775807", currency: "KWD", side: "debit" },
    { accountId: "payable", amount: "9223372036854775807", currency: "KWD", side: "credit" },
  ] },
];

export function replayInterchange(wasm: WasmSource) {
  function replay(edits: Edit[]) {
    const ledger = createLedger({ wasm });
    const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
    const { state: initial } = ledger.init({ ctx });
    const { state } = ledger.apply({ state: initial, baseTx: initial.tx, ctx, edits });
    return { state, trialBalance: ledger.trialBalance({ state }) };
  }
  const original = replay(fixture);
  const memo = 'Counter\t"sale"; café\nSecond line';
  const beancount = exportBeancount(original.state, {
    transactions: { sale: { narration: memo, payee: "A & B", tags: ["paid"], links: ["receipt-1"],
      metadata: { receipt: 'Drawer "2"' } } },
  });
  const iif = exportIif(original.state, { memos: { sale: memo } });
  const fromBeancount = replay(importBeancount(beancount).edits);
  const fromIif = replay(importIif(iif).edits);
  return { beancount, iif, original, fromBeancount, fromIif };
}
