# @mayotray/timesheets

Experimental `kind: "primitive"` for labor rules, paid leave and job costs. One
immutable policy and one host-selected currency per journal. All calculations
run in `mayotray.timesheets`, a pure Blood 0.0.26 engine with zero Wasm imports.
The root accepts bytes or a compiled module; only `/node` reads the file.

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
  groups continuous work within each day, including adjacent cost codes and
  explicit `unpaid` intervals. A gap at least as long as the required rest
  separates shifts. Short gaps, unpaid intervals and `unpaidBreakMinutes`
  within work count against the requirement. At the inclusive threshold,
  `flag` reports a shortfall without changing pay; `deduct` removes only
  the shortfall, latest work first, and reports `MealDeducted`.
- Only net `work` minutes enter thresholds. Daily OT/DT take precedence;
  weekly OT converts otherwise regular minutes chronologically, never paying
  two premiums for one minute. `seventhDay` applies only when all seven days
  in the configured week have positive work: first 480 minutes daily OT,
  then DT, using daily multipliers (defaults 15000 and 20000 bps).
  `pto` and `holiday` pay separately; `holidayMultiplierBps` defaults to 10000.
- A matching `shiftDifferentials` row adds `hourlyAddMinor` **or** `addBps`
  to the base hourly rate before premiums. Missing rates and burdens default
  to policy defaults or zero. Each worker carries exact fractional wages and
  extra burden through a report, rounding cumulative amounts independently
  to nearest minor unit, ties up. Each job gets the chronological difference.
  This conserves both totals exactly; calculate each pay period as one report,
  not as a sum of independently rounded subperiods. Inclusive day filters
  preserve earlier weekly hours and opening leave. Omit `period` for all days.
- An optional `pto` policy enforces a leave balance. Earn whole minutes with
  `accrualMinutesPerWorkedHour` (unvested sixtieths travel in `remainder`),
  or set `grantMinutesPerPeriod` and append `{ op: "grantPeriod", workerId,
  period }` in non-overlapping date order. Grants post at the start of day.
  Record usage as `kind: "pto"`. At each host-selected year end append
  `{ op: "rollover", workerId, throughDay }`, in increasing order. Rollover
  runs after that day's punches. Maximum and carryover caps forfeit excess
  whole minutes; `allowNegativeMinutes` is the maximum debt. Opening plus
  accruals and grants less usage and forfeitures must equal closing balance.

## Journal and integration

`apply` appends one event per edit atomically. `amendEntry` replaces the entire
entry under the same ID and clears approval; `voidEntry` retires the ID. Both
require `actor` and `reason`. `lockPeriod` advances a global inclusive cutoff
and, if `requireApproval`, checks every active entry through that day. Neither
old nor replacement dates can cross back into locked history. `transition`
refuses rewrites. `fork` retains events and resets tx only.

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

Limits: 1,024 edits per request, 4,096 journal events, 2 MiB snapshot, 32
shift rules, 16 metadata pairs per entry. IDs are 1–64 ASCII letters, digits,
`_`, `-` or `.`. Day ordinals are ±100,000,000. Maximum rounded span 1,500
minutes; hourly rates ≤5,000,000 minor units, flat additions ≤1,000,000,
premiums ≤50,000 bps, shift additions ≤10,000 bps and burden ≤100,000 bps.
All numeric fields are safe integers; `tx` and ledger amounts are decimal
strings. `TimesheetsError` extends `HostError`; limit details identify
`reason`, `observed` and `limit`.

Blood installation form (use a revision containing this experimental package;
the package version does not imply an existing release tag contains it):

```sh
blood pkg add --path blood/mayotray_timesheets --name mayotray.timesheets github:mayotray/mayotray@v0.2.0
```

## Trust Boundary

The engine proves deterministic replay, overlap exclusion, arithmetic and
leave conservation under supplied rules. The host owns accurate dates,
employee identity, authorization, lawful rule selection, review of findings,
actual payroll and taxes, durable storage, trusted build and history pins,
transport and ledger account mapping. A journal alone cannot authenticate an
actor or prove completeness. No scripts or ambient clocks run in the guest.
