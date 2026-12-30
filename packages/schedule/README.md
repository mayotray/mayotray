# @mayotray/schedule

Experimental **primitive** for dispatching jobs to finite-capacity crews or machines. The pure Blood engine takes integer milliseconds and active intervals. Project business hours, holidays, solar events, machine shifts or a custom calendar to `[startMs, endMs)` first. Nothing in the solver reads the clock or assumes a day length.

## Install

```sh
pnpm add @mayotray/schedule
# or
npm install @mayotray/schedule
```

## One shift, two promises

```ts
import { createSchedule } from "@mayotray/schedule";
import { loadScheduleWasm } from "@mayotray/schedule/node";

const kit = createSchedule({ wasm: loadScheduleWasm() });
const ctx = { clockMs: "0", timeZone: "UTC", tzVersion: "2026e", seed: "1" };
const hour = 3_600_000;
const crew = {
  id: "north", label: "North", capacity: 1, skills: ["install", "test"],
  setupBufferMs: hour / 4, availability: [{ startMs: 0, endMs: 8 * hour }],
};
const install = {
  id: "install", label: "Install", durationMs: 2 * hour, priority: 1,
  requiredCapacity: 1, requiredSkills: ["install"], predecessors: [],
};
const test = {
  ...install, id: "test", label: "Test", requiredSkills: ["test"], durationMs: hour,
  predecessors: [{ jobId: "install", lagMs: 0 }], dueMs: 4 * hour,
};
const { state } = kit.init({ ctx, resources: [crew], jobs: [install, test] });
const plan = kit.solve({ state }); // Test completes at 3.5 h.
const delay = kit.whatIfDelay({ state, jobId: "install", deltaMs: 2 * hour });
const late = delay.movedJobs.filter(job => job.newlyLate); // test
const outage = kit.whatIfOutage({ state, resourceId: "north", startMs: 2 * hour, endMs: 7 * hour });
const { state: next, diff } = kit.apply({
  state, ctx, baseTx: state.tx, edits: [{ op: "upsertJob", job: { ...install, durationMs: 3 * hour } }],
});
```

The browser/Worker root takes Wasm bytes or a compiled `WebAssembly.Module`. Bundle `@mayotray/schedule/wasm/schedule.wasm` or resolve `scheduleWasmUrl`; only `/node` reads files. `@mayotray/schedule/tools.json` describes paged snapshot and verified history calls. The CLI supports `inspect`, `audit`, `trace --target JOB_ID`, `impact --target JOB_ID` (structural successors) and `preview --set EDIT_JSON`.

## Dispatch rules

- IDs are unique per collection, 1–96 ASCII letters, digits, `_`, `-` or `.`. `init` and upserts order skills and predecessors; supply sorted, disjoint availability. Adjacent windows are contiguous. Jobs need **all** listed skills on a single resource. `costRateMinorPerHour` is metadata, not an optimization target.
- The engine rejects missing or repeated edges and reports a closed `CycleDetected` path. It reserves every pinned work interval, including its preceding setup, before other work. Pins must match the work duration exactly and occupy a continuous slot even for splittable jobs. `init`, edits and `solve` reject impossible appointments with `InfeasiblePin`; `details.reason` distinguishes `availabilityGap` (the reservation crosses a calendar hole), `availabilityWindow` (the reservation starts or ends outside the calendar), and `capacity` (the slot is overbooked or too small).
- Among dependency-ready jobs, higher priority wins, then earlier due time (absent last), earlier release (absent first), then lexical job ID. Each job takes the earliest feasible finish, breaking resource ties by ID. This is deterministic greedy leveling, not backtracking or a proof of global optimality.
- `earliestStartMs` and predecessor finish plus signed `lagMs` constrain **setup start**. `setupMs + setupBufferMs` occupies the same units immediately before work. An assignment's optional `setupSkippedWindow` reports the first eligible part of a window on the chosen resource that could not fit setup plus any work. Setup never straddles a gap.
- `splitAllowed` permits later work segments on the same resource without repeating setup. Optional `minSegmentMs` is a positive integer for split jobs. The solver skips shorter windows and first tries to keep every visit at or above the minimum, shortening an earlier visit if needed. If that cannot fit on a resource, the remaining work may finish in one shorter segment. A job shorter than the minimum may finish in one visit. If an unsplittable job would fit across multiple windows on one resource, it reports `RequiresSplit` instead of enabling splitting itself.
- Set `durationMs: 0` for a milestone. It lands at the first eligible instant inside a resource's half-open availability, respecting skills, release and predecessor lags even when that resource is fully booked. It uses no units or setup, so `requiredCapacity: 0` is allowed, positive `setupMs` is not, and the resource's setup buffer is ignored. It has one point segment (`startMs === endMs`); a pinned milestone likewise has equal endpoints.
- `dueMs` is soft. A feasible late job stays assigned; lateness is positive finish minus due. If no slot fits, the engine distinguishes missing skills, inadequate nominal capacity, blocked dependencies, an already impossible deadline at release (`MissedDeadline`), and exhausted availability. Makespan spans first setup or milestone to last finish, zero for an empty plan. Utilization is floor of 10,000 × occupied unit-ms / available unit-ms, including setup, zero for no availability.
- What-ifs are read-only. A nonnegative delay bounds the **baseline first work start** of a scheduled job; an outage removes a half-open interval. `movedJobs` tracks resource or time changes (`slipMs` compares first work starts). `blockedPins` reports the original pin and why it failed (`outage`, `predecessor`, or `releaseOrPredecessor`); those jobs also appear in `newlyUnscheduled` as `PinnedConflict`. No pin is moved or treated as completed. Direct outage conflicts lose their reservation in the scenario; appointments blocked by a release or dependency keep their original reservation, so flexible work cannot claim their slot. Unrelated changes are still reported, and jobs that remain unassigned count as unaffected.

## Persistence and limits

`init({ ctx })` starts empty. Batch `upsertResource`, `deleteResource`, `upsertJob` and `deleteJob` edits commit atomically at `baseTx`. Only inputs are persisted: `toRows`/`fromRows` expose `meta`, `job` and `resource` rows. Link selectors distinguish changed inputs from recomputed jobs, resource utilization and the aggregate dispatch. `createDurableSchedule({ wasm, store })` forwards strict host options including `requireBuild`, archives and build resolution. Supply `compileBuild(bytes)` from `@mayotray/host` for measured commits; `solve`, `whatIfDelay` and `whatIfOutage` accept an optional `at` revision. Detached `reexecute` uses the same kit without live writes.

Use safe integer JSON numbers; no fractional units. Limits per snapshot: 2,048 jobs, 256 resources, 1,000 units per resource/job, 32 skills per list, 16,384 edges, 16,384 windows, 32,768 output segments, 2 MiB encoded state, 4,096 edits per batch. Time fields are bounded by ±4,000,000,000,000,000 ms. Labels are at most 512 UTF-8 bytes and skills 96. Domain bounds return `ScheduleError("LimitExceeded", { reason, observed, limit })`; the shared ABI refuses frames over 8 MiB before dispatch. An unrepresentable total lateness or exhausted transaction returns `Overflow`.

Blood 0.0.26 source install syntax for the package version (use a checkout containing this experimental primitive until a release includes it):

```sh
blood pkg add --path blood/mayotray_schedule --name mayotray.schedule github:mayotray/mayotray@v0.2.0
```

## Trust Boundary

The solver checks the supplied graph, pins, active windows and capacity. The host must project accurate calendars and travel/setup constraints, authenticate changes, authorize releases, verify external history pins, and provide durable storage. A placement does not verify credentials, guarantee attendance or send a dispatch.
