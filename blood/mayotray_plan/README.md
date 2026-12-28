# mayotray.plan

Pure Blood project scheduling. The native API and `mayotray.plan_wasm` use the
same computation. The guest exports `mayotray_run` and accepts ABI v1 frames;
`info` lists its operations. No wall clock, filesystem, database or zone lookup
is needed.

## Inputs and replay

Start with `init` and use the returned `state` in `apply`:

```json
{
  "v": 1, "op": "init",
  "ctx": {"clockMs":"0","seed":"1","timeZone":"UTC","tzVersion":"2026e"},
  "calendar": {
    "start":{"year":2026,"month":3,"day":6},
    "startHour":9, "hoursPerDay":8, "workweek":["mo","tu","we","th","fr"],
    "holidaySets":[{"id":"office","dates":[{"year":2026,"month":3,"day":9}]}]
  }
}
```

`apply` takes `{v:1,op:"apply",state,baseTx:state.tx,ctx,edits}`. An example
`edits` array:

```json
[
  {"op":"upsertResource","resource":{"id":"crew","capacity":100}},
  {"op":"upsertTask","task":{"id":"frame","durationDays":1,"assignments":[{"resource":"crew","units":75}]}},
  {"op":"upsertTask","task":{"id":"fit","durationHours":4,"dependencies":[{"from":"frame","kind":"FS","lag":-2}],"assignments":[{"resource":"crew","units":50}]}},
  {"op":"upsertTask","task":{"id":"ready","dependencies":[{"from":"fit","kind":"FS"}]}}
]
```

Upserts replace entire records. `deleteTask` and `deleteResource` take `id`;
`setCalendar` takes `calendar`. References must resolve after the whole batch.
Inputs are stored in ID order, with incoming dependencies ordered by `(from,
kind)` and assignments by resource. IDs are 1–96 ASCII letters, digits, dots,
underscores or hyphens. Empty optional collections are omitted; derived times,
graph indexes and conflicts are never persisted. `changedInputs` and
`recomputedDependents` contain `mayotray.link` named elements under
`mayotray.plan.task`, `mayotray.plan.resource` or `mayotray.plan.project`.
Recomputation includes backward float changes and project-wide `criticalPath`
and `conflicts` invalidations.

`schedule` and `validate` take `state`. Use an immutable snapshot as the
baseline. `fork` resets its transaction to `"0"`; apply delays or actuals on the
fork, then call `compare` with `baseline` and the new `state`. It returns both
schedules, changes in critical membership and progress, signed shifts for matching tasks,
delayed milestones and makespan delta. Tight critical edges distinguish path
changes even if the set of critical tasks stays the same. Both snapshots must
use the same calendar and zone. `transition` takes `state`, `baseTx`, `ctx`
and a validated `target` and restores inputs at a new transaction.

## Time and scheduling conventions

- Durations are `durationDays * hoursPerDay + durationHours`, default zero
  (milestone). The default shift is 09:00–17:00 Monday–Friday. Use a sorted
  nonempty ISO weekday subset and sorted, unique holiday sets and dates.
  The start rolls forward to a business day. For an IANA `ctx.timeZone`,
  supply its TZif data as lowercase hex in `calendar.tzif`; UTC and calendar
  fixed offsets need none. The host pins those bytes and `tzVersion`.
  `mayotray.calendar` validates holidays, counts and advances business days,
  and resolves local times; ambiguous or nonexistent endpoints are refused.
- All CPM math uses integer working hours. `earlyStart`, `earlyFinish`,
  `lateStart`, `lateFinish` contain `hour` (working offset) and `ms` (decimal
  epoch milliseconds). A shift's close and the next opening have the same
  working offset. Positive durations end at close; starts and zero-length
  milestones use the next opening. `makespan`, float, lag and shifts are in
  working hours, not elapsed time. `finishMs` includes terminal milestones.
- Each incoming dependency constrains the named endpoints (`FS`, `SS`, `FF`,
  `SF`) with signed `lag` (default 0). `delayHours` adds a nonnegative wait
  after release and all incoming bounds. The backward pass caps every finish
  at makespan. `freeFloat` holds all other early times fixed; `totalFloat`
  allows successors to move. Zero total float is critical, including ties
  and binding deadlines. `CycleDetected.details.witness` is a closed directed
  walk from the lowest ID in any cyclic Tarjan component.
- `constraint` defaults to `{"kind":"ASAP"}`. `SNET`, `MSO`, `FNLT`, `MFO`
  take `at` as a local work date `{"date":{"year":2026,"month":3,"day":10},"hour":11}`.
  Starts must be in `[open, close)` and finishes in `(open, close]`; milestones
  use start semantics. Hard bounds that cannot be met return
  `InfeasibleConstraint` with the task ID. `actualStart` or `actualFinish`
  pins that endpoint with the planned duration; both together replace it with
  the observed working duration. `progress` is a recorded percentage, never
  an implicit duration estimate.
- Units and capacity are positive integers in the same caller-selected scale.
  Conflicts are constant-load, half-open intervals per resource split at each
  working day. Milestones consume no capacity. This is detection, not leveling.

Limits: 512 tasks, 4,096 dependencies, 128 resources, 2,048 assignments,
1,024 edits, 16 holiday sets/512 dates, 2,048 working days, 4,096 overload
intervals, 64 KiB TZif, 2 MiB snapshot and 8 MiB ABI frame. Check `code` and
`details` on refusal; no failed mutation advances state.
