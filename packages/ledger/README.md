# @mayotray/ledger

Use Ledger when the question is **what was posted, what reversed it, and why is this the balance?** Start with a throwaway journal and independently reconcile it against the invoice, bank statement, and approved accounting policy. A balanced journal is evidence of double entry, not permission to post it.

**Role:** Ledger is a primitive (`kind: "primitive"` in the MIT npm package manifest) for exact double-entry accounting. Its browser-clean root accepts Wasm bytes or a compiled module; `/node` reads the installed asset.

## Install

```sh
pnpm add @mayotray/ledger
# or
npm install @mayotray/ledger
```

## First checkable answer

```ts
import { createLedger } from "@mayotray/ledger";
import { loadLedgerWasm } from "@mayotray/ledger/node";

const ledger = createLedger({ wasm: loadLedgerWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const debit = (accountId: string, amount: string) =>
  ({ accountId, amount, currency: "USD", side: "debit" as const });
const credit = (accountId: string, amount: string) =>
  ({ accountId, amount, currency: "USD", side: "credit" as const });
const { state: empty } = ledger.init({ ctx });
const { state: issued } = ledger.apply({
  state: empty, baseTx: empty.tx, ctx,
  edits: [
    { op: "createAccount", id: "ar", kind: "asset", currency: "USD" },
    { op: "createAccount", id: "cash", kind: "asset", currency: "USD" },
    { op: "createAccount", id: "sales", kind: "income", currency: "USD" },
    { op: "createAccount", id: "fx", kind: "income", currency: "USD" },
    { op: "post", id: "invoice", date: "2026-01-01", lines: [debit("ar", "11000"), credit("sales", "11000")] },
  ],
});
console.log(ledger.explainBalance({ state: issued, accountId: "ar" }).balance); // "11000"
```

Amounts and rational FX terms are canonical decimal `i64` **strings**; use `BigInt` for exact arithmetic, not `Number`. The root export makes no filesystem or network calls. Serve `@mayotray/ledger/wasm/ledger.wasm` with your assets and pass its bytes or a compiled `WebAssembly.Module`; `ledgerWasmUrl` resolves to the installed asset for loaders that handle package-relative URLs. In a browser, for example, fetch from your own asset URL and give `await response.arrayBuffer()` to `createLedger({ wasm })`.

## Worked Edge-Case Examples

**The penny that balanced.** The invoice above creates a $110 receivable. The bank settled $112, so cash should be `11200` and the FX gain `200`. If you post `11201` and `201`, double entry still balances. The independent amounts catch the mistake:

```ts
const { state: paid } = ledger.apply({
  state: issued, baseTx: issued.tx, ctx,
  edits: [{ op: "post", id: "payment", date: "2026-01-17",
    lines: [debit("cash", "11201"), credit("ar", "11000"), credit("fx", "201")] }],
});
const { rows, totals } = ledger.trialBalance({ state: paid });
console.log(totals[0]); // { currency: "USD", debits: "22201", credits: "22201" }
for (const [id, expected] of [["cash", 11200n], ["fx", 200n]] as const) {
  const actual = rows.find(row => row.accountId === id)!.balance;
  console.log(id, BigInt(actual) - expected); // "cash" 1n, "fx" 1n
}
```

This example books only USD lines. For a journal entry containing two currencies, supply `rate: { base: "EUR", quote: "USD", numerator: "112", denominator: "100" }` and explicit clearing lines that balance each currency separately. The rate describes quote minor units per base minor unit. The engine requires `base debits × numerator = quote debits × denominator` exactly or returns `InvalidRate`; the host chooses the rate and books any rounding adjustment separately.

**Day-23 returned payment and interest reversal.** In a separate loan journal, start with $200 in receivables, book a $100 payment on January 17, then debit receivables and credit interest by 6¢ on January 22. Lock January 22 with `{ op: "closePeriod", through: "2026-01-22" }`. Suppose the bank returns the payment on day 23 and the approved policy calls for 12¢ on the original principal for that six-day interval. Append these edits, assuming the original IDs are `payment` and `interim`:

```ts
const correction = [
  { op: "reverse", entryId: "payment", id: "returned", date: "2026-01-23" },
  { op: "reverse", entryId: "interim", id: "undo-interest", date: "2026-01-23" },
  { op: "post", id: "corrected", date: "2026-01-23",
    lines: [debit("ar", "12"), credit("interest", "12")] },
] satisfies import("@mayotray/ledger").Edit[];
```

`explainBalance` now shows zero cash and `20012` receivables, with the complete day-17 and day-22 entries and their reversal IDs. The day-22 receivables remain `10006` in a `balanceSheet` dated January 22; `incomeStatement` for day 23 shows `6` net interest (−6¢ plus 12¢). Reversing on day 22 is refused with `PeriodClosed`. The engine copies original lines with sides swapped; it never replaces the original entry or computes the new accrual.

## Keep corrections and evidence separate

Use `createDurableLedger({ wasm, store })` to journal through the public `@mayotray/host` Brain runner. `store` supplies `doc`, `actor`, a `brain` port, `storage`, `authorize`, and `sampleContext`; set `build` to your artifact's identity. Use `create({ requestId })` and `apply({ requestId, baseTx, edits })` and keep the exact command for safe retry. `read({ at })` recovers a revision; `explainBalance({ accountId, at })` explains that revision. Report `asOfDate` filters entry dates **inside** the selected revision, not revisions of the chart. `revertTo` is refused as `AppendOnly`; use a new reversing entry. `fork` creates a new document at local tx `"0"` with the selected journal.

For downstream reports, record the chosen source revision and build with the output. `changesSince({ tx })` exposes named `mayotray.ledger` changes such as `balance/cash` and `reversedBy/payment`; a current balance alone cannot identify which Friday reports saw a bad posting.

For strict history, set `store.requireBuild: true` and pass `wasm: compileBuild(bytes)` from `@mayotray/host` to `createDurableLedger`. The wrapper forwards `store.archive` and `store.resolveKit`. Use `ledger.reexecute(slice, { start, end })` with trusted commit pins for replay without live writes.

## Install the Blood library

Run from a Blood 0.0.26 consumer once `v0.1.0` is published. With repository access, you can substitute an accessible tag or full commit.

```sh
blood pkg add --path blood/mayotray_ledger --name mayotray.ledger github:mayotray/mayotray@v0.1.0
blood pkg fetch && blood check
```

## Trust Boundary

Ledger checks balance, currency and journal invariants on supplied entries. A balanced entry is not evidence that an economic event occurred or that a posting meets accounting policy. The host owns trusted build and commit pins, authenticated authorization, durable storage and transport.

## Verified to Do What?

| Checked for `@mayotray/ledger` 0.1.0 (`mayotray.ledger/1`) | Not claimed |
| --- | --- |
| Each currency balances, amounts round-trip without float coercion, and a bad edit refuses the whole batch. The penny test independently detects both wrong amounts even when the trial balance passes. | Invoice correctness, chart classifications, settlement amount, or authority to post. |
| Period locks, immutable counter-entries, date-filtered statements, and posting explanations reconstruct the returned-payment example. | Interest, FX rates, rounding rules, tax treatment, or regulatory compliance. |
| A real Brain store rebuilds sparse rows after restart, preserves historical reads and reuses the exact receipt for an identical request. | An audit of the host process, a signed build attestation, or a record of every external report that read the ledger. |
| The isolated release Wasm has zero imports; the browser-facing root accepts supplied bytes or modules. | Permission to read bank records, transmit customer data, or give the host unrestricted access. |

Re-check the relevant evidence when the build, purpose, or permissions change. From the workspace, build first, then run `pnpm --filter @mayotray/ledger test` for the public SDK cases.

The six-kit close test carries Ledger cash through Link into Sheet cash, headroom, and funding approval. Plan uses the Calendar holiday to put the launch on December 15. A Friday return takes cash from `11200` to `0` and moves launch to December 17, 16 working hours later. After restarting between a target commit and Link's acknowledgment, the test reuses the same receipt, rejects stale acknowledgments, and uses the Graph to trace ten affected investor deliverables to the reversing entry. This tests the fixture's declared links and recorded provenance, not automatic discovery of outside reports. Run `pnpm build && pnpm --filter @mayotray/ledger test:packed` from the workspace to install the seven tarballs with an empty npm cache and compare the full replay and Brain storage on Node 24 and Bun 1.4.
