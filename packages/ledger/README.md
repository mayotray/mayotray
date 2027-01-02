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

### Native journal limits

A single Ledger document holds at most 1,024 accounts (including archived accounts), 4,096 entries (including reversals), and 1,024 period closes. Each entry carries at most 64 lines, each `apply` accepts at most 256 edits, and the encoded native snapshot must fit in 2 MiB. The byte limit can bind before the row limits. These are snapshot limits, not a cap on the number of durable commits. Closing a period or compacting history does not remove entries from the live journal or free capacity in it. Plan document boundaries before reaching a limit, and retain the original journal and pins for cross-document reporting and audit.

Ordinary durable commits project only changed account rows, newly appended entries and closes, and the transaction header. The Host still verifies that the patched rows reconstruct the exact canonical successor. The engine still opens and validates the journal, the revision still hashes the full snapshot, and checkpoints and cold recovery still check the full projection. Sparse writes do not make growing journals constant-time.

## Exchange a chart and journal

`@mayotray/ledger/beancount` and `@mayotray/ledger/iif` are opt-in, synchronous text adapters. Both work in browsers and Workers without Node, Wasm or other runtime imports outside the package. Import produces **proposed edits**, not a committed ledger. Inspect the annotations and reconcile the journal before replaying it.

```ts
import { exportBeancount, importBeancount } from "@mayotray/ledger/beancount";
import { exportIif, importIif } from "@mayotray/ledger/iif";

const bean = exportBeancount(issued, {
  transactions: { invoice: { narration: "January sale", tags: ["invoiced"], metadata: { reference: "A1" } } },
});
const iif = exportIif(issued, { memos: { invoice: "January sale" } });
for (const { edits } of [importBeancount(bean), importIif(iif)]) {
  let { state } = ledger.init({ ctx });
  for (let i = 0; i < edits.length; i += 256) {
    state = ledger.apply({ state, baseTx: state.tx, ctx, edits: edits.slice(i, i + 256) }).state;
  }
  console.log(ledger.trialBalance({ state }).totals); // USD: debits "11000", credits "11000"
}
```

Each `apply` is atomic, not the whole loop. Use a fresh scratch ledger and compare rows and totals, not revision numbers. Both adapters preserve native account and entry IDs, signed postings (debit positive), archive positions, exact FX terms and verified reversal links. They refuse period locks: use native snapshots and Brain for locks, history and evidence.

### Beancount

```beancount
2026-01-01 open Assets:Cash USD
2026-01-01 open Income:Sales USD
2026-01-02 ! "Counter sale" #review
  receipt: "A;1"
  Assets:Cash  125.50 USD
  Income:Sales  ; inferred as -125.50 USD
```

- `importBeancount(text, options?)` reads `open`, `close`, `*` and `!`, semicolon comments, quoted payee/narration, tags, links and metadata. `directives` keeps these annotations, including posting metadata, outside native edits. **Review pending `!` transactions**: replay posts them like `*`. One elided leg is filled only when exactly one currency has a nonzero residual. Declare accounts under `Assets`, `Liabilities`, `Equity`, `Income` or `Expenses`; each must use one currency. An unrestricted open takes its currency from postings, or `defaultCurrency` for an unused account. Close dates are inclusive; external closes archive after replay.
- `exportBeancount(state, options?)` maps dotted IDs to paths, normalizes components and disambiguates collisions. Native accounts have no calendar open/close dates: opens use `openDate` or the earliest entry (1970-01-01 for an empty journal), closes the last date. Entry IDs are default narrations. Supply `transactions[id]` with `flag`, `payee`, `narration`, `tags`, `links` (without prefixes) or string `metadata`. The `mayotray-` metadata prefix is reserved. Prices, lots, expressions, directives such as `include`, and multi-commodity accounts are not supported.

### IIF

- `importIif(text, options?)` reads a tab-delimited `!ACCNT` chart (`NAME`, `ACCNTTYPE`) and `!TRNS` / `!SPL` / `!ENDTRNS` blocks. `TRNSTYPE` must be `GENERAL JOURNAL` with `DATE` (`M/D/YYYY` or ISO), `ACCNT` and signed `AMOUNT` on every leg. `accounts` and `journals` retain the source fields, including `DOCNUM`, `NAME`, `CLASS` and `MEMO`. A unique ledger-compatible `DOCNUM` becomes the entry ID. Nonzero opening balances, unknown columns, missing splits and inconsistent dates are refused. External accounts use `CURRENCY` or `defaultCurrency` (USD by default).
- `exportIif(state, options?)` uses CRLF rows, `MM/DD/YYYY`, colon-separated subaccounts and doubled quotes in quoted fields. Supply free text in `memos[entryId]`. The `mayotray:` prefix in account `DESC` and the first split `MEMO` carries currency, scale, archive and reversal/FX information for reimport. **This is not native multi-currency support in a desktop importer.** Use single-home-currency journals there; confirm field limits, encoding and account mappings in a test company first.

### Precision and refusals

Amounts use decimal strings and `BigInt`, never floating point. Currency codes are three uppercase letters. Defaults are two minor digits with zero-, three- and four-digit exceptions (e.g. JPY, KWD, CLF). Pass the same `scales` on both sides for other conventions, e.g. `{ scales: { BTC: 8 } }` (0–18 digits). Nonzero sub-minor digits, zero postings, i64 overflow, unbalanced entries and ambiguous account IDs are refused. Each currency must balance separately. For two currencies without explicit FX metadata, the exact ratio of debit totals in minor units supplies the ledger rate, not a market quote.

Both paths export `LedgerInterchangeError` with a `code` such as `Syntax`, `Unsupported`, `LimitExceeded`, `InvalidAmount` or `UnbalancedEntry`. Limits include 4 MiB UTF-8, 65,536 rows, 4,096 code units per text value, 16,384 per Beancount line, 64 IIF columns, 1,024 accounts, 4,096 entries, 64 postings per entry and a 2 MiB native snapshot. `pnpm --filter @mayotray/ledger test:packed` compares the same Wasm journal, trial balances and exported text byte-for-byte on Node 24, Bun 1.4 and a browser-targeted bundle.

## Install the Blood library

From your Blood 0.0.30 project, run:

```sh
blood pkg add --path blood/mayotray_ledger --name mayotray.ledger github:mayotray/mayotray@v0.4.0
blood pkg fetch && blood check
```

## Trust Boundary

Ledger checks balance, currency and journal invariants on supplied entries. A balanced entry is not evidence that an economic event occurred or that a posting meets accounting policy. The host owns trusted build and commit pins, authenticated authorization, durable storage and transport.

## Verified to Do What?

| Checked for `@mayotray/ledger` 0.4.0 (`mayotray.ledger/1`) | Not claimed |
| --- | --- |
| Each currency balances, amounts round-trip without float coercion, and a bad edit refuses the whole batch. The penny test independently detects both wrong amounts even when the trial balance passes. | Invoice correctness, chart classifications, settlement amount, or authority to post. |
| Period locks, immutable counter-entries, date-filtered statements, and posting explanations reconstruct the returned-payment example. | Interest, FX rates, rounding rules, tax treatment, or regulatory compliance. |
| A real Brain store rebuilds sparse rows after restart, preserves historical reads and reuses the exact receipt for an identical request. | An audit of the host process, a signed build attestation, or a record of every external report that read the ledger. |
| The isolated release Wasm has zero imports; the browser-facing root accepts supplied bytes or modules. | Permission to read bank records, transmit customer data, or give the host unrestricted access. |

Re-check the relevant evidence when the build, purpose, or permissions change. From the workspace, build first, then run `pnpm --filter @mayotray/ledger test` for the public SDK cases.

The six-kit close test carries Ledger cash through Link into Sheet cash, headroom, and funding approval. Plan uses the Calendar holiday to put the launch on December 15. A Friday return takes cash from `11200` to `0` and moves launch to December 17, 16 working hours later. After restarting between a target commit and Link's acknowledgment, the test reuses the same receipt, rejects stale acknowledgments, and uses the Graph to trace ten affected investor deliverables to the reversing entry. This tests the fixture's declared links and recorded provenance, not automatic discovery of outside reports. Run `pnpm build && pnpm --filter @mayotray/ledger test:packed` from the workspace to install the seven tarballs with an empty npm cache and compare the full replay and Brain storage on Node 24 and Bun 1.4.
