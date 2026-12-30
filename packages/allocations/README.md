# @mayotray/allocations

Experimental `mayotray.allocations` primitive for revenue, asset expense,
loans and cost sharing. The zero-import Blood Wasm engine accepts explicit
periods, not a calendar or a clock. Every successful schedule sums exactly to
its target in minor units; for loans this is principal, with interest separate.

## Install

```sh
pnpm add @mayotray/allocations
# or
npm install @mayotray/allocations
```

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
| `exact_day_proration` | Same plus `serviceStartMs`, `serviceEndMs`; choose elapsed milliseconds (default) or caller-counted service days. |
| `weighted_split` | `targetTotalMinor`, `remainderPolicy`; each period supplies a nonnegative `weight`. |
| `depreciation` | `remainderPolicy`, `depreciation: { costMinor, salvageMinor, formula }`; cost less nonnegative salvage is the target. |
| `amortization` | `loan: { principalMinor, rate, paymentMinor? }`; each period may override rate and cash. |

Proportional splits truncate toward zero. `first_period` or `last_period`
puts all residual cents on the first or last **positive-weight** period.
`largest_remainder` awards one signed cent per remaining unit by descending
absolute fractional remainder, earliest input first on ties. No positive
weight means refusal. Negative totals work symmetrically, including credits.

### Calendar days versus elapsed time

`weightMode: "ms"` uses the exact intersection of each period with the
service window. Gaps are excluded. For local calendar days, use
`weightMode: "period_weight"` and supply **covered** days as `weight` on
every period. The caller counts partial days and applies the time zone;
weights must be nonnegative and zero outside the service window. They are
not multiplied by elapsed time. For example, Chicago's March and November
2026 are 743 and 721 hours. Weights `"31"` and `"30"` in a 365-day, $120,000
contract allocate $10,191.78 and $9,863.01 instead of $10,178.08 and $9,876.71.

### Depreciation

Depreciation formulas are `straight_line`, `sum_of_years_digits` (N through
1), `units_of_production` (use period weights), and `double_declining_balance`
(twice book divided by useful periods, rounded half up, capped at salvage).
For the latter, set `switchToStraightLine: true` inside `depreciation` to
switch when straight-line equals or exceeds the unrounded declining charge.
The remaining straight-line tail uses the chosen policy. Without a switch,
the last period sweeps any balance above salvage.

DDB keeps the original useful life when cost, salvage or remaining periods
change. A $100,000 ten-year asset with $64,000 left after two years still
charges $12,800 in year three. Set `depreciation.usefulPeriods` explicitly
to change the divisor (e.g. `8` for a new eight-period life); it carries
forward into later revisions. Counts are positive JSON integers up to 4,096.
By default each posted period compounds separately. For annual depreciation
on monthly books set `periodsPerRateStep: 12` and supply 60 months for a
five-year asset: calculate at 2/5 once per year, then split that annual
charge across the 12 months with the same remainder policy. Useful life and
each changed tail must contain whole rate steps.

### Loan terms

Use a rational rate (`{ numerator: "1", denominator: "240" }` for 5% nominal
annual divided by 12) or `partsPerHundredMillion`. Its exact denominator
is **100,000,000**: `"500000"` = 0.5%, `"1000000"` = 1% and `"100000000"`
= 100%. `microBasisPoints` is a legacy spelling for the same unit, not a
literal micro-basis-point count. Never combine forms. Rates range from zero
through 100% per period. The engine
computes the ordinary-annuity payment exactly, rounds it once half up to
minor units, then rounds interest half up on each opening balance. A fixed
positive payment can override the calculation; negative amortization is
refused. Principal is capped at the outstanding balance, zero after early
payoff, and swept in full in the final period. `amountMinor` equals
`principalMinor`; add `interestMinor` for cash paid. `endingBalanceMinor`
is zero on the last row. All monetary totals and cash payments must fit i64.

`periodRate` replaces the base rate for that interval only. Supply an exact
fraction for Actual/360: 6% for 31 days is `186/36000`, not a rounded monthly
rate. `scheduledPaymentMinor` replaces that period's cash payment. Neither
changes the default payment computed at the plan rate. For example, the first
two interest-only installments of a $1,000,000 loan can be expressed as:

```ts
const loanPlan = { method: "amortization", loan: {
  principalMinor: "100000000", rate: { partsPerHundredMillion: "500000" },
  paymentMinor: "500000",
} } as const;
const installments = [
  { ...periods[0], periodRate: { numerator: "186", denominator: "36000" }, scheduledPaymentMinor: "516667" },
  { ...periods[1], periodRate: { numerator: "168", denominator: "36000" }, scheduledPaymentMinor: "466667" },
  { ...periods[2], periodRate: { numerator: "186", denominator: "36000" } },
];
```

The last payment normally clears principal plus calculated interest; an
explicit last payment must match. For contractual fixed cash, set
`loan.fixedFinalPayment: true` and supply `paymentMinor` or a final override.
The final interest then equals cash less remaining principal; negative interest
is refused. For a draw or remeasurement, set `loan.remeasurePrincipal: true`
on the revision and supply the new **cumulative** `principalMinor` (at least
the posted principal). The host books the principal adjustment separately.

## Journal, limits and integration

`apply` batches `createSchedule`, `markPosted`, `modifySchedule` and
`terminateEarly` atomically at `baseTx`. Post in order. A modification
supplies the **new cumulative target** and only future periods; it cannot
reuse a posted ID or move back into a posted interval. Split a mid-period
change at the effective instant and post the earned stub before repricing.
Pass `effectiveMs` on `modifySchedule` to require the old open tail and the
replacement to start at that boundary. Exact-day revisions also reject
skipping the start of the first unposted service interval. The engine cannot
infer an unreported effective date. Resubmitting the same plan and exact
open tail advances tx but retains the existing revision and every rounded
row; no period selectors are invalidated.
Asset revisions use revised cost less salvage less already posted expense.
Loan revisions normally preserve principal and recalculate on the balance.
Termination requires an explicit `catchUpPeriod` unless the target already
equals the posted total; a loan settlement pays all outstanding principal
and one period at the plan rate by default. To avoid a full period's interest,
pass `accruedInterestMinor` on `terminateEarly` (`"0"` for same-day payoff)
**or** `periodRate` on the catch-up period (e.g. `10/3100` for 10 days of a
31-day month at 1%). Do not supply a scheduled payment on that period.
For a write-off, explicitly supply `forgivenPrincipalMinor` equal to the
difference between cumulative principal and `targetTotalMinor`. Interest
is on the pre-write-off balance. Forgiveness is a separate non-cash posting,
not part of `amountMinor`. Settlement can be posted but not re-planned.

Snapshots store schedule inputs and posted prefix counts. `getSchedule`
materializes `posted` flags and amounts by replay, including earlier locked
revisions. Reads and edits replay only selected schedules, checking framing,
headers and aggregate budgets globally. Identical calendars are decoded once
among untouched records within a request. Use `validate` to check **all**
financial invariants on imported snapshots. `fork` also validates the entire
snapshot and resets tx, not locks;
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

Bounds: 256 schedules and 256 edits per batch, 256 revisions per schedule,
4,096 periods per revision (8,192 for weighted splits, 600 for loans), 32,768 stored periods across
revisions and settlements, 32,768 cumulative periods projected by plan edits,
4 MiB snapshots. Optional `metadata` accepts up to 16 ID keys with 512-byte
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
calls and a single post across 256 schedules sharing a 32-month calendar,
including input decoding and output encoding, with 10 warmups and 31
samples per scenario. Memory is the Wasm linear-memory high water in bytes.

## Trust Boundary

The engine guarantees arithmetic conservation, not compliance with a revenue
standard, suitability of depreciation policy, or the truth of service dates,
usage, rates or contractual adjustments. The host chooses calendars and
account mappings, verifies history and trusted pins, authorizes posting and
re-planning, and owns idempotent external writes, durable storage and transport.
An isolated snapshot is not proof that a prior revision was not replaced.
