# @mayotray/reconcile

Experimental `mayotray.reconcile` primitive for signed, two-pool reconciliation.
The same clearing journal works for bank statements and books, payments and
invoices, card receipts and expenses, or supplier statements and payables.
There is no domain runtime dependency beyond `@mayotray/host`.

## Install

```sh
pnpm add @mayotray/reconcile
# or
npm install @mayotray/reconcile
```

## Worked example

```ts
import { createReconcile } from "@mayotray/reconcile";
import { loadReconcileWasm } from "@mayotray/reconcile/node";

const kit = createReconcile({ wasm: loadReconcileWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const root = kit.init({ ctx });
const usd = { currency: "USD", dateMs: "0", counterparty: "customer" };
const { state } = kit.addItems({ ...root, ctx, baseTx: "0", items: [
  { ...usd, side: "left", id: "wire", amountMinor: "148500" },
  { ...usd, side: "right", id: "a", amountMinor: "50000" },
  { ...usd, side: "right", id: "b", amountMinor: "60000" },
  { ...usd, side: "right", id: "c", amountMinor: "40000" },
] });
const rules = [
  { id: "reference", kind: "exact_ref_amount" },
  { id: "wire-fee", kind: "subset_sum_1_to_n", matchCounterparty: true,
    maxVarianceMinor: "1500", varianceKind: "fee", maxGroupSize: 3 },
] as const;
const { proposals, exceptions } = kit.proposeMatches({ state, rules });
if (exceptions.length || !proposals[0]) throw Error("Review required");
const next = kit.clear({ state, ctx, baseTx: state.tx, group: proposals[0] });
const period = { statementStartMinor: "0", statementEndMinor: "148500", cutoffMs: "0" };
const closed = kit.closePeriod({ state: next.state, ctx, baseTx: next.state.tx, ...period });
const [adjustment] = kit.toLedgerPostings({ state: closed.state });
// adjustment.lines: debit fee 1500, credit reconciliation 1500 (USD)
```

All amounts and UTC millisecond timestamps are canonical signed i64 decimal
strings. Both pools use the **same sign convention**. Every group must satisfy
`sum(leftAllocations) + sum(variances) == sum(rightAllocations)` in one currency.
A withheld fee is positive here: the wire was 1,500 minor units short. Negative
variances swap the debit and credit. Posting templates cover all six variance
kinds on active groups; supply your own ledger entry ID, date and account mapping.
They do not post, deduplicate or reverse entries in an external ledger.

## Bank statements

The optional `/ofx` and `/camt053` modules are synchronous TypeScript with
no runtime imports outside the package. They work in browsers and Workers.
Decode the file to a string using its declared character set first. Each
import returns **one account, one currency, one statement**. Keep the
original file for evidence: these are reconciliation projections, not
lossless editors for institution headers, addresses or extension data.

```ts
import { createReconcile, type Item } from "@mayotray/reconcile";
import { importOfx, exportOfx } from "@mayotray/reconcile/ofx";
import { importCamt053, exportCamt053 } from "@mayotray/reconcile/camt053";

function settle(wasm: WebAssembly.Module, source: string, format: "ofx" | "camt053",
                books: readonly Item[], verifiedOpeningMinor: string) {
  const statement = format === "ofx" ? importOfx(source) : importCamt053(source);
  if (statement.losses?.length) throw Error("Review unmapped bank fields");
  if (statement.period.statementStartMinor !== verifiedOpeningMinor) throw Error("Review opening balance");
  const kit = createReconcile({ wasm });
  const ctx = { clockMs: statement.endMs, seed: "1", timeZone: "UTC", tzVersion: "2026e" };
  const added = kit.addItems({ ...kit.init({ ctx }), baseTx: "0", ctx,
    items: [...statement.items, ...books] }); // independently sourced right-side items
  const matched = kit.autoMatch({ state: added.state, baseTx: added.state.tx, ctx,
    rules: [{ id: "bank", kind: "exact_ref_amount" }] });
  if (matched.exceptions.length) throw Error("Ambiguous references");
  return kit.closePeriod({ state: matched.state, baseTx: matched.state.tx, ctx, ...statement.period });
}

// Normalized statements, not arbitrary snapshots, are the export inputs.
const bankXml = exportOfx(importOfx(ofxText));
const statementXml = exportCamt053(importCamt053(camtText));
```

Both importers produce `items` for the **left** pool and a `period` for
`closePeriod`. `startMs`, `endMs`, `item.dateMs` and balance `dateMs` are
UTC epoch millisecond strings. Dates without a time mean midnight; a
date-only period end includes that entire day. Missing offsets mean UTC.
Money is signed i64 `amountMinor`, never rounded. The ISO 4217 exponent
defaults to 2 for USD/EUR/GBP, 0 for JPY, 3 for KWD, etc. Pass
`{ exponent: 3 }` as the second import argument to override (0–9), including
on re-import: neither format carries this override. Unknown codes require
an explicit scale. Neither codec performs currency conversion.

Both importers report unread entry and transaction elements in an optional
`losses` array (omitted when empty). Each `StatementLoss` contains the `field`
name and its parent `location`, such as `STMTTRN[1]` or
`Ntry[2]/NtryDtls/TxDtls`. Entries are numbered from one in document order.
The report identifies omitted fields without copying their values. Review it
before matching, closing or exporting a normalized statement; export cannot
restore those fields. Statement headers and account-level data are outside
this report.

- **OFX / QFX / QBO**: OFX 1.x `OFXHEADER:100` SGML permits unclosed
  leaves, while 2.x XML requires closing tags. Supply a bank `STMTRS` or
  card `CCSTMTRS` with account details, `CURDEF`, `BANKTRANLIST` including
  `DTSTART`/`DTEND`, and `LEDGERBAL`. `ledgerBalance` and optional
  `availableBalance` contain `{ amountMinor, dateMs }` from `BALAMT` and
  `DTASOF`. Only ledger funds determine the close. **OFX does not provide
  the opening balance**: the importer infers it as ledger minus the net
  posted movement. Verify the prior close, statement completeness and
  as-of date independently. `DTPOSTED` supports milliseconds and signed
  hour offsets such as `[-5:EST]` and `[5.5:IST]`. `ref` is the trimmed,
  ASCII-lowercased FITID; `metadata.fitId` retains case. The item ID is
  stable per account and normalized FITID. Duplicate IDs fail rather than
  being silently dropped. `NAME` maps to `counterparty`, `MEMO` to `memo`,
  and `metadata` includes `trnType` and optional `checkNum`. Unmapped
  fields such as `REFNUM` and `SIC` are reported as losses. Export emits
  OFX 2.2 XML and refuses fields or currencies outside that schema's limits.
- **ISO 20022**: reads `camt.053.001.02` through `.08`, including prefixed
  XML, and writes `.08`. Supply `Stmt/Id`, `Acct/Id` (IBAN or other),
  dated `OPBD` and `CLBD` balances and `BOOK` entries. `openingBalance`
  and `closingBalance` use the bank's own figures, never a recomputed
  close. `FrToDt` overrides the balance dates for period boundaries.
  `CRDT` is positive, `DBIT` negative. `BookgDt` wins over `ValDt`;
  `metadata` preserves both when present. The reference preference is
  entry then transaction `AcctSvcrRef`, `EndToEndId`, then `NtryRef`,
  ignoring `NOTPROVIDED`. Repeated `Ustrd` lines join with LF. The
  counterparty is the debtor on a credit and creditor on a debit. IDs
  use account, statement ID and entry position, not a possibly repeated
  payment reference. Unmapped fields such as `Chrgs` (charges), `RtrInf`
  (return information) and `AddtlNtryInf` (entry notes) are reported as
  losses. Check overlapping deliveries at the host.

Both subpaths export `StatementError` with `code` and `field`. These
bounded readers validate the supported profile, not every XSD rule.
They refuse malformed XML, DTDs, declared entities, mixed currencies,
zero items, out-of-period postings, unsupported corrections or pending
lists, and multi-statement, paged, batched or structured-remittance input.
Limits include 8 MiB UTF-8 per document, 131,072 elements, 32 nesting
levels, 16 attributes per element, 16,384 items and 512 bytes per mapped
text field. The guest's independent snapshot and matching budgets still
apply. Review account ownership and source authenticity before closing.

## Journal and matching

- `apply({state, baseTx, ctx, edits})` atomically applies `addItems`, `clear`,
  `unmatch`, `autoMatch` and `closePeriod` edits. Their payloads are respectively
  `{items}`, `{group}`, `{clearingId}`, `{rules}` and `{period}`. `state.items`
  is sorted by globally unique ID; every row is `{item, openAmountMinor}`.
  `state.events` records clearings, reversals and certificates in order. Validation
  replays them and checks every balance. Fork resets tx but retains locks and history.
- Manual `clear` supports many-to-many signed allocations. A payment of `"60000"`
  against an invoice of `"100000"` allocates `"60000"` to each side and leaves
  `"40000"` open. Unmatch restores both amounts and retains the old group ID.
- A pass uses remaining balances. `exact_ref_amount` requires an identical
  nonempty reference after trimming and ASCII case folding, currency and amount.
  `tolerance_1_to_1` requires `maxDateWindowMs`. `subset_sum_1_to_n` and
  `n_to_1` search sets of 2–8 items, optionally within a date window.
  All automatic passes require equal currency and, by default, sign. For non-reference passes
  `matchCounterparty` requires a nonempty normalized match, `maxVarianceMinor`
  defaults to zero and `varianceKind` defaults to `other`.
- In rule order, lower absolute variance then lower maximum date distance wins;
  exact references ignore dates. Equal-score overlapping candidates are grouped
  into `AmbiguousCandidate` exceptions listing **all** involved IDs. No member
  of such a tie is eligible for a weaker pass. `autoMatch` commits only unique
  proposals; exceptions are in `diff.exceptions`. No callbacks, truncation or
  ID-based tiebreaks. The proposal ID is a convenience, not authority to clear:
  submit accepted proposals against the original revision.
- `certificate({state, period})` or `closePeriod({..., leaveOpen: true})`
  previews without a write. Closing requires continuity with the previous
  statement, an increasing cutoff, no open left lines through cutoff, and
  `statementStartMinor + clearedLeftMinor == statementEndMinor`. Specify
  `currency` for mixed pools. Periods follow left dates. Groups cannot straddle
  a left cutoff. Outstanding right amounts at cutoff are `inTransit`, even if
  already assigned to a later statement. They may clear in later periods;
  closed statement allocations cannot be reversed or backdated.

### Credits and returned payments

For a `15000` wire against invoices `10000`, `8000` and credit `-3000`, try a
signed exact subset **before** allowing a fee. With all four items open and
the same counterparty, only the first rule fires, leaving no variance:

```ts
const netRules = [
  { id: "net", kind: "subset_sum_1_to_n", allowMixedSign: true, matchCounterparty: true },
  { id: "fee", kind: "subset_sum_1_to_n", maxVarianceMinor: "3000", varianceKind: "fee" },
] as const;
const result = kit.autoMatch({ state, ctx, baseTx: state.tx, rules: netRules });
```

`allowMixedSign` applies only to `subset_sum_1_to_n` and `n_to_1`. It includes
credits and oversized invoices, pruning only when the remaining positive and
negative sums cannot reach the target window. Normalized counterparties must
agree even without `matchCounterparty`; missing and blank parties form one
unlabelled pool. Use `matchCounterparty: true` to exclude that pool, or supply
an independently verified remittance pool. A tolerance is not evidence of a
fee. Subsets use whole open balances; partial applications remain manual.

For a dishonored deposit **before close**, unmatch its prior clearing, add
the actual returned bank line, then clear just the two statement legs:

```ts
const returned = kit.clear({ state, ctx, baseTx: state.tx, group: {
  id: "return", sameSideCancellation: true,
  leftAllocations: [
    { itemId: "deposit", amountMinor: "10000" },
    { itemId: "nsf", amountMinor: "-10000" },
  ],
  rightAllocations: [], variances: [],
} });
```

This leaves the underlying invoice open. The explicit flag requires at least
two allocations on exactly one side, one currency, zero signed total and no
variances. Either side can cancel; its own dates govern the cutoff and lock.
`unmatch` restores the legs before close. After close, supply actual return
and reinstatement lines in an open period instead of altering settled history.

## Integration and bounds

Browsers and Workers pass bytes or a compiled module to the root factory.
The `/node` loader reads the same `./wasm/reconcile.wasm` asset.
`createDurableReconcile({wasm, store})` forwards strict host options, including
`requireBuild`, archive and resolver. Use `compileBuild(bytes)` for measured
builds. Historical reads accept `at`; detached `reexecute` verifies pinned slices.
`toRows`/`fromRows` preserve item and event rows. Changes use named selectors
in namespace `mayotray.reconcile`, including `item/<id>`, `clearing/<id>`,
`open/<id>`, `closedThrough/<currency>`, `certificate`, `proposals` and
`ledgerPostings`. Publish exact open values with the Link `i64Decimal` tag.
The offline CLI accepts item IDs for trace and impact. `./tools.json` contains
data-only schemas; resolve history proofs before invoking the SDK.

Limits: 16,384 items and events each, 64 closes, 256 edits, 256 allocations
per side, 16 variances per group, 16,384 posting templates,
64-byte ASCII IDs (`A-Z a-z 0-9 _ . -`), 16 metadata entries and 512-byte
strings. The independent snapshot limits (6 MiB and 499,984 JSON nodes)
reserve room for replay within ABI v1 (8 MiB frames, 500,000 input nodes).
Large metadata or diffs can hit a byte or node limit before the item ceiling.
A batch permits one automatic search, up to 16 passes, 4,194,304 pair checks,
8,192 choices per pass and 100,000 subset steps in total. Exact lookups use
currency, normalized reference and signed open amount. Tolerance passes
partition by currency and sign and intersect inclusive date and amount windows
before charging pairs. Dense ties still count in full.
`maxCandidates` (24), `maxGroupSize` (8) and `maxSteps` (100,000) may
lower the subset bounds. Domain budget errors carry `reason`, `observed` and
`limit`. Narrow the pass instead of relying on a partial search result.

After building, run `node packages/reconcile/scripts/benchmark-scale.mjs`
from the workspace root for warm guest medians, p95 and memory pages. Pass
the previous 4,096-item release Wasm path as the sole argument to measure its
refusals on the same inputs; those timings are not successful matches.

From your Blood 0.0.30 project, run:

```sh
blood pkg add --path blood/mayotray_reconcile --name mayotray.reconcile github:mayotray/mayotray@v0.4.0
```

## Trust Boundary

The zero-import guest proves arithmetic, allocation, rule and period invariants
over supplied facts, not bank authenticity, completeness or accounting policy.
The host owns authorization, source identity, trusted build and commit pins,
storage durability, transport, account mapping and review of proposed matches.
