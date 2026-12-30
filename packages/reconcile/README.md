# @mayotray/reconcile

Experimental `mayotray.reconcile` primitive for signed, two-pool reconciliation.
The same clearing journal works for bank statements and books, payments and
invoices, card receipts and expenses, or supplier statements and payables.
There is no domain runtime dependency beyond `@mayotray/host`.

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
  All automatic passes require equal currency and sign. For non-reference passes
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

Limits: 2 MiB snapshots, 4,096 items and events each, 64 closes, 256 edits,
64 allocations per side, 16 variances per group, 4,096 posting templates,
64-byte ASCII IDs (`A-Z a-z 0-9 _ . -`), 16 metadata entries and 512-byte
strings. A batch permits one automatic search, up to 16 passes, 4,194,304
pair checks, 8,192 choices per pass and 100,000 subset steps in total.
`maxCandidates` (24), `maxGroupSize` (8) and `maxSteps` (100,000) may
lower the subset bounds. Domain budget errors carry `reason`, `observed` and
`limit`. Narrow the pass instead of relying on a partial search result.

Blood 0.0.26, source workspace `blood/mayotray_reconcile`. Installation command
for a distribution containing this package (not present in the original tag):

```sh
blood pkg add --path blood/mayotray_reconcile --name mayotray.reconcile github:mayotray/mayotray@v0.2.0
```

## Trust Boundary

The zero-import guest proves arithmetic, allocation, rule and period invariants
over supplied facts, not bank authenticity, completeness or accounting policy.
The host owns authorization, source identity, trusted build and commit pins,
storage durability, transport, account mapping and review of proposed matches.
