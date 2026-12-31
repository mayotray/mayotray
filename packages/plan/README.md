# @mayotray/plan

Use this kit when you need to answer “What moved the launch?” from an explicit
task graph, a working calendar, and two reviewable snapshots. Start with a
baseline and run what-ifs on a fork rather than overwriting a committed plan.
If your existing planner passes the checks below and gives you the replay
evidence you need, you may not need to replace it.

**Role:** Plan is a primitive (`kind: "primitive"` in the MIT npm package manifest) for dependency scheduling over caller-provided calendars. The Blood engine uses Calendar's public date/time helpers; the SDK does not load a separate Calendar engine.

## Install

```sh
pnpm add @mayotray/plan @mayotray/host
# or
npm install @mayotray/plan @mayotray/host
```

For the durable example, add `@mayotray/brain` if you need a Brain Wasm module.

## First checkable answer

```js
import { createPlan } from "@mayotray/plan";
import { loadPlanWasm } from "@mayotray/plan/node";

const plan = createPlan({ wasm: loadPlanWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const calendar = { start: { year: 2026, month: 3, day: 6 } };
const { state: empty } = plan.init({ ctx, calendar });
const { state: baseline } = plan.apply({
  state: empty, baseTx: empty.tx, ctx,
  edits: [
    { op: "upsertTask", task: { id: "build", durationHours: 4 } },
    { op: "upsertTask", task: { id: "launch", dependencies: [{ from: "build", kind: "FS" }] } },
  ],
});
const { state: preview } = plan.fork({ state: baseline });
const { state: delayed } = plan.apply({
  state: preview, baseTx: preview.tx, ctx,
  edits: [{ op: "upsertTask", task: { id: "build", durationHours: 4, delayHours: 2 } }],
});
const answer = plan.compare({ baseline, state: delayed });
console.log(answer.makespanDelta, answer.delayedMilestones);
// 2 [{ id: "launch", startDelta: 2, finishDelta: 2 }]
```

The root import does not read files or make network requests. In a browser,
serve the `@mayotray/plan/wasm/plan.wasm` asset (the SDK exports its
`planWasmUrl`). Fetch or supply approved bytes yourself:

```js
import { createPlan, planWasmUrl } from "@mayotray/plan";

const response = await fetch(planWasmUrl);
if (!response.ok) throw new Error(`Could not load plan.wasm: ${response.status}`);
const plan = createPlan({ wasm: await response.arrayBuffer() });
```

`createPlan` also accepts a compiled `WebAssembly.Module`. Keep the exact Wasm
build and its inputs with a decision you may need to check later.

## Exchange a project as MSPDI XML

`@mayotray/plan/mspdi` reads and writes a bounded task profile in the
`http://schemas.microsoft.com/project` namespace. The codec itself needs
neither Wasm nor a DOM. Apply the returned edits to a new plan to check the
schedule; keep `project` alongside it for a document round trip.

```js
import { createPlan } from "@mayotray/plan";
import { loadPlanWasm } from "@mayotray/plan/node";
import { importMspdi, exportMspdi } from "@mayotray/plan/mspdi";

const source = `<Project xmlns="http://schemas.microsoft.com/project">
  <Name>Release</Name><StartDate>2026-03-06T09:00:00</StartDate>
  <Tasks>
    <Task><UID>42</UID><ID>1</ID><Name>Build</Name><Duration>PT8H0M0S</Duration></Task>
    <Task><UID>7</UID><ID>2</ID><Name>Launch</Name><Milestone>1</Milestone>
      <PredecessorLink><PredecessorUID>42</PredecessorUID><Type>1</Type>
        <LinkLag>600</LinkLag><LagFormat>5</LagFormat></PredecessorLink>
    </Task>
  </Tasks>
</Project>`;
const { project, edits } = importMspdi(source);
const plan = createPlan({ wasm: loadPlanWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const empty = plan.init({ ctx, calendar: project.calendar }).state;
const { state } = plan.apply({ state: empty, baseTx: empty.tx, ctx, edits });
const { xml, losses } = exportMspdi(project);
console.log(plan.schedule({ state }).makespan, losses.length, importMspdi(xml).edits.length);
// 9 0 2
```

- `project.tasks` retains document order, numeric `uid` and `rowId`, names,
  notes, WBS, outline numbers and levels, summary and milestone flags, planned
  `start`/`finish` and numbered baseline dates and durations. Summary rows
  describe groups, not additional work. Only leaves become `upsertTask` edits.
  Planned dates are not constraints, and XML baselines are not snapshots for
  `compare`. Actual dates and `ASAP`, `MSO`, `MFO`, `SNET`, `FNLT` constraints
  do enter the schedule. The engine checks their feasibility.
- Links use **UID**, not display ID or name. Types `0/1/2/3` mean `FF/FS/SF/SS`.
  `LinkLag` is signed tenths of a minute (600 per working hour).
  `Duration` uses `PT` hours, minutes and seconds. Durations, lags, actuals,
  constraints and the project start must resolve to whole hours; no rounding.
  Dates are local `YYYY-MM-DDThh:mm:ss`, interpreted with the caller's `ctx`.
  `StartDate` sets the opening hour; `MinutesPerDay` defaults to 480 on a
  Monday–Friday week. Task durations normalize to hours at that day length.
- `exportMspdi(state)` also accepts a native snapshot. It uses task IDs as
  names and assigns numeric UIDs, retaining nonmatching native IDs in the
  `Text1` custom field aliased `mayotray.plan.id`. It does not invent planned
  dates, restore absent document metadata, or embed revision or context data.
  The XML header defaults to `SaveVersion` 14 and `CurrencyCode` USD; costs
  are outside this profile.
- Both calls throw `PlanInterchangeError` (a `HostError` with `code` and
  `details.location` / `details.detail`) by default on a lossy conversion.
  Pass `{ partial: true }` as the second argument to review `losses` for
  omitted elements, resources, assignments, delays or custom calendar rules.
  Malformed or unsafe XML, unsupported attributes, inexact units, duplicate
  IDs, cycles and missing, external or summary predecessors still fail.
  Limits include 8 MiB of UTF-8 XML, 32 levels, 1,024 rows and 8,192 links.
  DTDs and custom entities are forbidden.

`@mayotray/plan/mspdi/tools.json` provides the two JSON Schema 2020-12
descriptors. The host resolves artifact references and pages the losses.

## Worked edge cases

### A Friday finish is not a Tuesday start

In New York, take a Friday 09:00–17:00 shift, the spring clock change that
Sunday, and an office holiday on Monday. A one-working-day task starts at
**2026-03-06 14:00 UTC** and finishes at **22:00 UTC**. Its `FS` milestone
lands at **2026-03-10 13:00 UTC**, which is still 09:00 local. The finish and
milestone both have working offset `8`; that does not make them the same
instant. This uses a deliberately small TZif fixture for the March 2026
transition, not a complete `America/New_York` zone file:

```js
const localCtx = { ...ctx, timeZone: "America/New_York", tzVersion: "spring-example" };
const tzif =
  "545a696632000000000000000000000000000000000000000000000000000000000000000000000100000004ffffb9b0000045535400" +
  "545a6966320000000000000000000000000000000000000000000000000000000000000100000002000000080000000069ad1e70" +
  "01ffffb9b00000ffffc7c0010445535400454454000a0a";
const { state: localEmpty } = plan.init({
  ctx: localCtx,
  calendar: {
    ...calendar, tzif,
    holidaySets: [{ id: "office", dates: [{ year: 2026, month: 3, day: 9 }] }],
  },
});
const { state: localPlan } = plan.apply({
  state: localEmpty, baseTx: localEmpty.tx, ctx: localCtx,
  edits: [
    { op: "upsertTask", task: { id: "work", durationDays: 1 } },
    { op: "upsertTask", task: { id: "launch", dependencies: [{ from: "work", kind: "FS" }] } },
  ],
});
const result = plan.schedule({ state: localPlan });
console.log(result.makespan, result.finishMs);
// 8 "1773147600000" (Tuesday at 13:00 UTC)
```

For real plans, pin complete TZif bytes and their `tzVersion`. The engine does
not consult the machine’s time zone database.

### Which predecessors set the date?

`plan.drivingEdges({ state })` returns every dependency whose source endpoint
plus signed lag and target delay equals the target endpoint, in working hours.
The result includes ties and noncritical tasks, ordered by `(to, from, kind)`.
For the first example:

```js
console.log(plan.drivingEdges({ state: baseline }));
// [{ from: "build", kind: "FS", to: "launch" }]
```

An edge can be tight even if its endpoints have different timestamps. On a
normal Monday–Friday calendar a Friday 17:00 finish and the following Monday
09:00 milestone tie at hour 8. `plan.schedule({ state }).criticalEdges`
includes all tight edges between tasks with zero total float. Neither list
picks a single winner when a task constraint also binds.

`makespan` and `finishMs` take the maximum early finish across **all** tasks,
in working hours and epoch milliseconds respectively. A long `SS` or `SF`
predecessor can outlast its successors. A milestone at Monday opening moves
the project finish past Friday close without adding work hours. `freeFloat`
holds successors at their early times and cannot exceed `totalFloat` or
`makespan - earlyFinish.hour`. With no successors it equals `totalFloat`.

### A cycle gives you something to fix

If `a` waits for `c`, `b` waits for `a`, and `c` waits for `b`, the kit
refuses the whole batch and returns the closed directed witness
`["a", "b", "c", "a"]`. The witness is stable if you send the same three
edits in a different order. Follow it to inspect the constraints; the
engine does not choose which dependency to remove.

```js
try {
  plan.apply({
    state: empty, baseTx: empty.tx, ctx,
    edits: [["a", "c"], ["b", "a"], ["c", "b"]].map(([id, from]) => ({
      op: "upsertTask", task: { id, dependencies: [{ from, kind: "FS" }] },
    })),
  });
  throw new Error("Expected the cycle to be rejected");
} catch (error) {
  if (error.code !== "CycleDetected") throw error;
  console.log(error.details.witness); // ["a", "b", "c", "a"]
}
```

### Project limits

A snapshot can hold 1,024 tasks, 8,192 dependencies across all tasks, 128
resources and 2,048 assignments, subject to the 2 MiB snapshot cap. Send at
most 1,024 edits per batch. For a project at the task limit, initialize its
calendar and resources first, then submit the tasks together. Exceeding a
limit refuses the batch with `LimitExceeded`; no dependencies are discarded.

## Durable plans

`createDurablePlan({ wasm, store, calendar })` accepts a `store` with a
`@mayotray/host` `BrainPort`, `StorageAdapter`, document and actor IDs,
an authorization callback, and a `sampleContext` function. `calendar`
is the genesis calendar; use a `setCalendar` edit for subsequent changes.
Load Brain separately (for example from `@mayotray/brain/wasm/mayotray_brain.wasm`).
`MemoryStorage` is for previews and tests; use a persistent adapter in
production.

```js
import { createWasmBrainPort, MemoryStorage } from "@mayotray/host";
import { createDurablePlan } from "@mayotray/plan";

// brainWasm is an approved Brain-capable WebAssembly.Module.
const durable = createDurablePlan({
  wasm: loadPlanWasm(),
  calendar,
  store: {
    brain: createWasmBrainPort(brainWasm),
    storage: new MemoryStorage(),
    doc: "launch-plan",
    actor: "planner",
    authorize: ({ actor }) => actor === "planner",
    sampleContext: () => ctx,
  },
});
await durable.create({ requestId: "genesis" });
console.log((await durable.schedule({ at: "0" })).makespan); // 0
```

`apply` and `revertTo` require a `requestId` and `baseTx`. Use the same
request ID and the same input when recovering a lost receipt.
`snapshot({ at })` returns `{ revision, state }`; `drivingEdges({ at })`
reports the active links at that revision. `compare({ baseline, at })`
compares to that revision (or the current head if `at` is omitted). A revert
restores inputs at a **new** revision. `changesSince({ tx })` includes named
task, resource, and project diffs so a host can decide what to refresh; it
does not deliver updates to other systems.

For strict history, set `store.requireBuild: true` and pass
`wasm: compileBuild(bytes)` from `@mayotray/host` to `createDurablePlan`. The
wrapper forwards `store.archive` and `store.resolveKit`. Use
`durable.reexecute(slice, { start, end })` with trusted pins for replay without
live writes.

## Install the Blood library

From your Blood 0.0.28 project, run:

```sh
blood pkg add --path blood/mayotray_plan --name mayotray.plan github:mayotray/mayotray@v0.0.28-rev.1
blood pkg fetch && blood check
```

## Trust Boundary

Plan computes schedules and identifies overload from supplied constraints. It cannot certify progress, staff availability or approval to reschedule work. The host owns trusted build and commit pins, authenticated authorization, durable storage and transport.

## Verified to do what?

- The suite checks all four dependency types (`FS`, `SS`, `FF`, `SF`), signed
  working-hour lags, the holiday/DST boundary above, and deterministic cycle
  refusal. A positive duration ends at the shift close; a zero-duration
  milestone uses the next opening at that same work offset. Ambiguous or
  nonexistent local times are refused, not silently shifted.
- Checks distinguish **detecting** resource overload from repairing it. The
  kit reports overloaded half-open intervals but does not level resources,
  verify staffing, or produce a feasible staffing assignment.
- A baseline comparison checks critical tasks and edges, progress changes,
  shifts and delayed milestones using the **same** calendar and zone.
  Progress and actual endpoints are caller-supplied facts, not predictions
  or evidence that work happened. `upsertTask` replaces the whole task, so
  include the fields you want to retain.
- Epoch milliseconds, context integers and revisions are decimal strings.
  Working-hour offsets and resource loads are integers bounded by the engine
  to exact JavaScript numbers. No floating-point conversions are needed.
- The built Wasm has zero imports. The durable tests check receipt replay,
  historical reads, forks, and forward reverts through a real Brain. These
  checks do not authorize writes, certify inputs, or prove that a downstream
  export used a particular revision. Record that revision, the Wasm build
  and calendar inputs when you produce a report others may rely on.

Source: [`mayotray.plan`](https://github.com/mayotray/mayotray/tree/main/blood/mayotray_plan) and
[`mayotray.plan_wasm`](https://github.com/mayotray/mayotray/tree/main/blood/mayotray_plan_wasm). MIT licensed.
