# @mayotray/timesheets

Experimental `kind: "primitive"` for labor rules, paid leave and job costs. One
immutable policy and one host-selected currency per journal. All calculations
run in `mayotray.timesheets`, a pure Blood 0.0.30 engine with zero Wasm imports.
The root accepts bytes or a compiled module; only `/node` reads the file.

## Install

```sh
pnpm add @mayotray/timesheets
# or
npm install @mayotray/timesheets
```

## Worked example

```ts
import { createTimesheets } from "@mayotray/timesheets";
import { loadTimesheetsWasm } from "@mayotray/timesheets/node";

const kit = createTimesheets({ wasm: loadTimesheetsWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const policy = {
  weekStartDay: 1, defaultHourlyRateMinor: 2400, defaultBurdenBps: 1250,
  dailyOt: { thresholdMinutes: 480, multiplierBps: 15000 },
  dailyDoubleTime: { thresholdMinutes: 720, multiplierBps: 20000 },
  weeklyOt: { thresholdMinutes: 2400, multiplierBps: 15000 },
  seventhDay: true, requireApproval: true,
  pto: { accrualMinutesPerWorkedHour: 3, maxBalanceMinutes: 4800,
    carryoverCapMinutes: 2400, allowNegativeMinutes: 0 },
};
const { state } = kit.apply({
  ...kit.init({ ctx, policy }), ctx, baseTx: "0", edits: [
    { op: "recordEntry", entry: { id: "m1", workerId: "alex", workDay: 4,
      startMs: 374400000, endMs: 406800000, costCode: "fit", kind: "work" } },
    { op: "approveEntry", actor: "lead", entryId: "m1" },
    { op: "lockPeriod", actor: "lead", throughDay: 4 },
  ],
});
const period = { startDay: 4, endDay: 10 };
const summary = kit.summarizePeriod({ state, period });
const costs = kit.jobCostSummary({ state, period });
```

Alex worked 480 regular minutes and 60 daily overtime minutes, earned 27
minutes of leave and received 22,800 minor units of gross pay. Job `fit` costs
25,650 including burden. Its two neutral movements are `wages` for `"22800"`
and `burden` for `"2850"`. Map each amount to equal debit/credit lines with
your currency, cost accounts, payable account, posting date and unique ID
before applying to `mayotray.ledger`. No posting or tax filing is implicit.

## Rules and precision

- `workDay` is the caller's local work date as a signed day ordinal (1970-01-01
  = 0, Thursday); `weekStartDay` is 0 Sunday through 6 Saturday. Pass absolute
  `[startMs, endMs)` integer punches. Split at local day boundaries in the host.
  The engine never infers dates, time zones or holidays. Same-worker intervals
  must not overlap, even across different date tags. Refusals include both IDs.
- Omit `rounding` for minute-aligned punches, or supply `{ incrementMinutes:
  15, mode: "nearest" }` (`floor` and `ceil` also supported). Rounding uses
  epoch multiples, ties toward later time. Empty rounded spans are refused.
- `mealBreak: { afterMinutes: 360, requiredMinutes: 30, mode: "deduct" }`
  groups untagged punches by worker and local date, then absolute start time.
  An intervening punch on a different date cannot split a group, even if a
  clock change repeats midnight. Adjacent jobs and explicit `unpaid` intervals
  stay together. A missing interval at least as long as the first required rest
  separates groups. Short gaps, explicit rest and `unpaidBreakMinutes` count
  toward the requirement. Paid leave and holidays interrupt work.
- Instead of `mealBreak`, supply `mealBreaks`, e.g.
  `[{ afterMinutes: 301, requiredMinutes: 30, mode: "flag" },
  { afterMinutes: 601, requiredMinutes: 60, mode: "flag" }]`. Both elapsed
  thresholds and **cumulative** rest requirements must strictly increase.
  Thresholds are inclusive: a 780-minute shift with 30 minutes of recorded
  rest is short 30, not 60. Recorded rest satisfies the earliest rule first.
  Each rule covers only its incremental shortfall. `flag` preserves pay;
  `deduct` removes minutes from the latest work first. `MealMissing` and
  `MealDeducted` report the respective totals on the first work entry.
- Set the same `shiftId` on all parts of one shift (including explicit rest)
  to group them in absolute time across midnight. Within a worker, each ID
  identifies a distinct shift; gaps count as rest without splitting the shift.
  Use distinct IDs for separate shifts. A 20:00–04:30 shift split at midnight
  has 240 and 270 minutes. With that shared ID and the 360/30 deduction above,
  the second part loses 30 minutes; daily OT still uses two different dates.
  The independent `shiftTag` selects a rate differential.
- Only net `work` minutes enter thresholds. Daily OT/DT take precedence;
  weekly OT converts otherwise regular minutes chronologically, never paying
  two premiums for one minute. `seventhDay` applies only when all seven days
  in the configured week have positive work: first 480 minutes daily OT,
  then DT, using daily multipliers (defaults 15000 and 20000 bps).
  `pto` and `holiday` pay separately; `holidayMultiplierBps` defaults to 10000.
- A matching `shiftDifferentials` row adds `hourlyAddMinor` **or** `addBps`
  to the base hourly rate before premiums. Missing rates and burdens default
  to policy defaults or zero. In `regularRateBasis: "entry_rate"` (default),
  premiums use each entry's rate. Each worker carries exact fractional wages and
  extra burden through a report, rounding cumulative amounts independently
  to nearest minor unit, ties up. Each job gets the chronological difference.
  This conserves both totals exactly; calculate each pay period as one report,
  not as a sum of independently rounded subperiods. Inclusive day filters
  preserve earlier weekly hours and opening leave. Omit `period` for all days.
- `regularRateBasis: "weighted_average"` uses each worker's **whole recorded
  workweek**, even for one-day reports. The exact rate per minute is straight
  work earnings (including differentials) divided by paid work minutes. Leave,
  holidays, unpaid time, burden and premiums are excluded from that ratio.
  Each job retains its straight wages. Premium minutes add the weighted rate
  times `(multiplierBps - 10000) / 10000` (half time at 15000, full extra
  time at 20000). The engine rounds gross wages and extra burden on unrounded
  wages independently, once per worker-week, nearest cent with ties up. It
  distributes residual cents separately by largest fractional remainder
  across entries, breaking ties by work date then start time, before filtering
  days or combining jobs. A leave-only week has no work premium.
- An optional `pto` policy enforces a leave balance. Earn whole minutes with
  `accrualMinutesPerWorkedHour` (unvested sixtieths travel in `remainder`),
  or set `grantMinutesPerPeriod` and append `{ op: "grantPeriod", workerId,
  period }` in non-overlapping date order. Grants post at the start of day.
  Record usage as `kind: "pto"`. At each host-selected year end append
  `{ op: "rollover", workerId, throughDay }`, in increasing order. Rollover
  runs after that day's punches. Maximum and carryover caps forfeit excess
  whole minutes; `allowNegativeMinutes` is the maximum debt. Opening plus
  accruals and grants less usage and forfeitures must equal closing balance.

For example, with just `weeklyOt: { thresholdMinutes: 2400, multiplierBps:
15000 }` and `regularRateBasis: "weighted_average"`, 30 hours at $20 and
20 hours at $30 yield $1,200 straight plus 10 × $24 × ½ = **$1,320** in
either order. With the default entry basis the same orders pay $1,350 or
$1,300. Select the basis explicitly for your reviewed policy; see
[29 CFR 778.115](https://www.law.cornell.edu/cfr/text/29/778.115).

## Journal and integration

`apply` appends one event per edit atomically. `amendEntry` replaces the entire
entry under the same ID and clears approval; `voidEntry` retires the ID. Both
require `actor` and `reason`. `lockPeriod` advances a global inclusive cutoff
and, if `requireApproval`, checks every active entry through that day. Neither
old nor replacement dates can cross back into locked history. A shift touching
a locked day cannot gain, lose or replace parts on open days. Weighted mode
also freezes entry edits in the rest of that worker's affected week, including
shifts touching it: submit the complete week before locking any part of it.
Other workers and unrelated later weeks remain editable. `transition` refuses
rewrites. `fork` retains events and resets tx only.

`{ op: "approveEntries", actor: "lead", entryIds: ["m1", "m2"] }` approves
the listed active entries in one event. The list is nonempty; an unknown,
repeated, already-approved or locked ID rejects the whole edit. For 250 workers
× 14 punches, append four record batches of 1,024 / 1,024 / 1,024 / 428,
then apply one approval list and `lockPeriod` together. That uses 3,502 events;
individual approvals use 7,001. Replay indexes absolute ends per worker in
ordered trees, so out-of-order imports need no repeated vector shifts. Run
`pnpm --filter @mayotray/timesheets bench` for sorted, daily and reverse imports.

`createDurableTimesheets({ wasm, store })` forwards strict host options.
Use `compileBuild(bytes)` with `requireBuild: true`, then `create({ requestId,
names: [policy] })`. The host supports detached slice replay and reads at a
prior `at` transaction. `toRows` / `fromRows` store one metadata row and
ordered event rows. Link selectors in `mayotray.timesheets` include
`entry/<id>`, `grant/<worker>`, `rollover/<worker>`, `lockedThrough`,
`worker/<worker>` and `jobCostSummary`. Keep publication pins and cursors
outside the journal.

The `./tools.json` catalog covers inspect, audit, trace and impact by worker,
preview, and both period reads. The offline CLI accepts the five common verbs,
e.g. `mayotray trace shift.json --target alex --json`. Audit treats missing
meals and unapproved entries as findings. Preview uses one `--set` edit.

When approval is required, a batch cannot fill the last journal slot while
any entry still needs approval. One `approveEntries` event can approve them all.

Limits: 1,024 edits per request, 16,384 journal events, 16,384 IDs per batch
approval, 2 MiB snapshot, 32 shift differentials, 16 meal rules and 16
metadata pairs per entry. IDs are 1–64 ASCII letters, digits,
`_`, `-` or `.`. Day ordinals are ±100,000,000. Maximum rounded span 1,500
minutes; hourly rates ≤5,000,000 minor units, flat additions ≤1,000,000,
premiums ≤50,000 bps, shift additions ≤10,000 bps and burden ≤100,000 bps.
All numeric fields are safe integers; `tx` and ledger amounts are decimal
strings. `TimesheetsError` extends `HostError`; limit details identify
`reason`, `observed` and `limit`.

From your Blood 0.0.30 project, run:

```sh
blood pkg add --path blood/mayotray_timesheets --name mayotray.timesheets github:mayotray/mayotray@v0.3.0
```

## Trust Boundary

The engine proves deterministic replay, overlap exclusion, arithmetic and
leave conservation under supplied rules. The host owns accurate dates,
employee identity, authorization, lawful rule selection, complete weekly
earnings and hours, meal timing, waivers and review of findings,
actual payroll and taxes, durable storage, trusted build and history pins,
transport and ledger account mapping. A journal alone cannot authenticate an
actor or prove completeness. No scripts or ambient clocks run in the guest.
Recheck historical journals containing interleaved work dates before changing
the pinned build: the corrected daily grouping may differ from a prior report.
