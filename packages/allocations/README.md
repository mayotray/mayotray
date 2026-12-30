# @mayotray/allocations

Experimental `mayotray.allocations` primitive for revenue, asset expense,
loans and cost sharing. The zero-import Blood Wasm engine accepts explicit
periods, not a calendar or a clock. Every successful schedule sums exactly to
its target in minor units; for loans this is principal, with interest separate.

## Worked example

```ts
import { createAllocations } from "@mayotray/allocations";
import { loadAllocationsWasm } from "@mayotray/allocations/node";

const kit = createAllocations({ wasm: loadAllocationsWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const scheduleId = "annual";
const periods = [
  { periodId: "jan", startMs: "1767225600000", endMs: "1769904000000" },
  { periodId: "feb", startMs: "1769904000000", endMs: "1772323200000" },
  { periodId: "mar", startMs: "1772323200000", endMs: "1775001600000" },
];
const plan = {
  method: "exact_day_proration", remainderPolicy: "largest_remainder",
  serviceStartMs: "1768521600000", serviceEndMs: "1775001600000",
  targetTotalMinor: "7501",
} as const;
const created = kit.createSchedule({
  ...kit.init({ ctx }), ctx, baseTx: "0", scheduleId, currency: "USD", periods, plan,
});
const posted = kit.markPosted({ state: created.state, baseTx: "1", ctx, scheduleId, periodId: "jan" });
const revised = kit.modifySchedule({
  state: posted.state, baseTx: "2", ctx, scheduleId, periods: periods.slice(1),
  plan: { ...plan, targetTotalMinor: "9000" },
});
const result = kit.getSchedule({ state: revised.state, scheduleId });
const closed = kit.terminateEarly({
  state: revised.state, baseTx: "3", ctx, scheduleId, targetTotalMinor: "2400",
  catchUpPeriod: { periodId: "settle", startMs: "1769904000000", endMs: "1770508800000" },
});
const postings = kit.toLedgerPostings({ state: closed.state, scheduleId, periodId: "settle" });
```

January remains posted for 1,600. `result.periods` sums to 9,000, not 9,000
plus the posted amount. Cancellation replaces the two open rows with an 800
settlement. `postings` has a balanced debit/credit pair without account IDs.
Map the sides to accounts per component; swap that mapping for `reversed: true`.
Zero movements are omitted. The engine never posts to a ledger itself.

## Plans and rounding

All amounts, weights, UTC millisecond instants and rate parts are canonical
signed i64 decimal **strings**, never JSON numbers. Periods are half-open
`[startMs, endMs)`, strictly positive, ordered and non-overlapping. For
`weighted_split`, consecutive lines within a revision can share an identical interval. IDs
match `[A-Za-z0-9_.-]{1,64}`; currency is three uppercase ASCII letters.

| `method` | Plan terms |
| --- | --- |
| `even_periods` | `targetTotalMinor`, `remainderPolicy`; equal weights. |
| `exact_day_proration` | Same plus `serviceStartMs`, `serviceEndMs`; weight is the exact overlap in milliseconds. Gaps are excluded from the denominator. |
| `weighted_split` | `targetTotalMinor`, `remainderPolicy`; each period supplies a nonnegative `weight`. |
| `depreciation` | `remainderPolicy`, `depreciation: { costMinor, salvageMinor, formula }`; cost less nonnegative salvage is the target. |
| `amortization` | `loan: { principalMinor, rate, paymentMinor? }`; the rate applies once per supplied period. |

Proportional splits truncate toward zero. `first_period` or `last_period`
puts all residual cents on the first or last **positive-weight** period.
`largest_remainder` awards one signed cent per remaining unit by descending
absolute fractional remainder, earliest input first on ties. No positive
weight means refusal. Negative totals work symmetrically, including credits.

Depreciation formulas are `straight_line`, `sum_of_years_digits` (N through
1), `units_of_production` (use period weights), and `double_declining_balance`
(twice book divided by useful periods, rounded half up, capped at salvage).
For the latter, set `switchToStraightLine: true` inside `depreciation` to
switch when straight-line equals or exceeds the unrounded declining charge.
The remaining straight-line tail uses the chosen policy. Without a switch,
the last period sweeps any balance above salvage.

Loan rates can be rational (`{ numerator: "1", denominator: "240" }` for
5% nominal annual divided by 12), or `{ microBasisPoints: "500000" }`
for **0.5%** per period. A unit is one millionth of a percentage point, i.e. a fraction
of `1/100000000`. Rates range from zero through 100% per period. The engine
computes the ordinary-annuity payment exactly, rounds it once half up to
minor units, then rounds interest half up on each opening balance. A fixed
positive payment can override the calculation; negative amortization is
refused. Principal is capped at the outstanding balance, zero after early
payoff, and swept in full in the final period. `amountMinor` equals
`principalMinor`; add `interestMinor` for cash paid. `endingBalanceMinor`
is zero on the last row. All monetary totals and cash payments must fit i64.

## Journal, limits and integration

`apply` batches `createSchedule`, `markPosted`, `modifySchedule` and
`terminateEarly` atomically at `baseTx`. Post in order. A modification
supplies the **new cumulative target** and only future periods; it cannot
reuse a posted ID or move back into a posted interval. Split a mid-period
change at the effective instant and post the earned stub before repricing.
Asset revisions use revised cost less salvage less already posted expense.
Loan revisions preserve original principal and recalculate on the balance.
Termination requires an explicit `catchUpPeriod` unless the target already
equals the posted total; a loan settlement pays all outstanding principal
and one period of interest. Settlement can be posted but not re-planned.

Snapshots store schedule inputs and posted prefix counts. `getSchedule`
materializes `posted` flags and amounts by replay, including earlier locked
revisions. `validate` checks the same invariants. `fork` resets tx, not locks;
arbitrary `transition` is refused. `toRows` / `fromRows` separate schedule
headers from plan revisions so posting need not rewrite period lists.
Diff selectors in `mayotray.allocations` are `schedule/<id>` for inputs and
`period/<id>/<periodId>` for changed or removed outputs. Publish minor units
over Link as `i64Decimal`, not a float or formatted text.

Use `createDurableAllocations({ wasm, store })` with `compileBuild(bytes)`
and `store.requireBuild: true` for measured commits. It forwards host options,
archive and resolver stores, detached `reexecute` and historical reads via
`getSchedule({ at, scheduleId })` and `toLedgerPostings({ at, scheduleId, periodId })`.
The browser-clean root accepts bytes or a compiled module. The `/node`
loader reads `@mayotray/allocations/wasm/allocations.wasm`.
`@mayotray/allocations/tools.json` describes five inspection verbs and both
reads; use a schedule ID for CLI `trace` and `impact` and an edit for `preview`.

Bounds: 256 schedules and 256 edits per batch, 64 revisions per schedule,
4,096 periods per revision (600 for loans), 8,192 stored periods across
revisions and settlements, 32,768 cumulative periods projected by plan edits,
2 MiB snapshots. Optional `metadata` accepts up to 16 ID keys with 512-byte
UTF-8 string values. Domain budget refusals include `{ reason, observed, limit }`.
Arithmetic overflow is a refusal, never saturation; a single minimum-i64
credit cannot be exported as a positive i64 ledger line. ABI v1 additionally
limits frames to 8 MiB and 500,000 nodes.

Blood installation form for a release containing this package (use a checkout
for this unreleased addition; the existing v0.2.0 tag predates it):

```sh
blood pkg add --path blood/mayotray_allocations --name mayotray.allocations github:mayotray/mayotray@v0.2.0
```

`pnpm --filter @mayotray/allocations bench` measures warm `getSchedule`
calls, including input decoding and output encoding, with 10 warmups and 31
samples per scenario. Memory is the Wasm linear-memory high water in bytes.

## Trust Boundary

The engine guarantees arithmetic conservation, not compliance with a revenue
standard, suitability of depreciation policy, or the truth of service dates,
usage, rates or contractual adjustments. The host chooses calendars and
account mappings, verifies history and trusted pins, authorizes posting and
re-planning, and owns idempotent external writes, durable storage and transport.
An isolated snapshot is not proof that a prior revision was not replaced.
