import { canonical, HostError, loadEngine } from "@mayotray/host";
import { createSchedule, fromRows, ScheduleError, toRows, type Job, type Resource } from "@mayotray/schedule";
import { loadScheduleWasm } from "@mayotray/schedule/node";
import { expect, it } from "vitest";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "any" };
const wasm = new WebAssembly.Module(loadScheduleWasm());
const kit = createSchedule({ wasm });
const resource = (id: string, extra: Partial<Resource> = {}): Resource => ({
  id, label: "Lathe", capacity: 1, skills: ["turn", "mill"], availability: [{ startMs: 0, endMs: 100 }], ...extra,
});
const job = (id: string, extra: Partial<Job> = {}): Job => ({
  id, label: "Part", durationMs: 10, priority: 1, requiredCapacity: 1, requiredSkills: ["turn"], predecessors: [], ...extra,
});
const after = (jobId: string, lagMs = 0) => [{ jobId, lagMs }];
const init = (jobs: Job[], resources = [resource("a")]) => kit.init({ ctx, jobs, resources });
function refused(run: () => unknown, code: string) {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(HostError);
    expect(error).toBeInstanceOf(ScheduleError);
    expect(error).toMatchObject({ code });
    return (error as ScheduleError).details;
  }
  throw new Error(`Expected ${code}`);
}

it("selects the highest priority ready job, then due, release and ID; newly ready work competes immediately", () => {
  const jobs = [
    job("f"), job("e"), job("d", { dueMs: 40, earliestStartMs: 2 }), job("c", { dueMs: 40, earliestStartMs: 1 }),
    job("b", { dueMs: 35 }), job("a", { priority: 2 }), job("g", { priority: 9, predecessors: after("a") }),
  ];
  const plan = kit.solve(init(jobs));
  expect(plan.assignments.map(a => [a.jobId, a.setupStartMs])).toEqual([
    ["a", 0], ["b", 20], ["c", 30], ["d", 40], ["e", 50], ["f", 60], ["g", 10],
  ]);
  expect(plan.totalLatenessMs).toBe(10);
});

it("uses the earliest finish, breaks ties by resource ID, and never charges setup twice", () => {
  const input = init([job("x", { setupMs: 2, splitAllowed: true, requiredSkills: ["mill", "turn"] })], [
    resource("a", { setupBufferMs: 8 }), resource("c", { setupBufferMs: 4 }),
    resource("b", { availability: [{ startMs: -1, endMs: 3 }, { startMs: 8, endMs: 20 }] }),
    resource("d", { skills: ["mill"] }),
  ]);
  expect(kit.solve(input).assignments).toEqual([{ jobId: "x", resourceId: "b", setupStartMs: -1, latenessMs: 0,
    segments: [{ startMs: 1, endMs: 3 }, { startMs: 8, endMs: 16 }] }]);
  const switched = kit.whatIfOutage({ ...input, resourceId: "b", startMs: 8, endMs: 20 });
  expect(switched.movedJobs).toMatchObject([{ jobId: "x", afterResource: "c", slipMs: 5 }]);
});

it("treats adjacent windows as continuous and detects a later split finish with no start slip", () => {
  const input = init([job("x", { dueMs: 10, splitAllowed: true })], [resource("a", {
    availability: [{ startMs: 0, endMs: 3 }, { startMs: 3, endMs: 20 }],
  })]);
  expect(kit.solve(input).assignments[0]?.segments).toEqual([{ startMs: 0, endMs: 10 }]);
  expect(kit.whatIfOutage({ ...input, resourceId: "a", startMs: 5, endMs: 10 }).movedJobs)
    .toMatchObject([{ jobId: "x", slipMs: 0, beforeEndMs: 10, afterEndMs: 15, newlyLate: true }]);
  expect(kit.whatIfDelay({ ...input, jobId: "x", deltaMs: 0 }).unaffectedCount).toBe(1);
});

it("reserves every pin including setup before dispatch; rejects overlapping pins, closed time and broken dependencies", () => {
  const pin = (id: string, startMs: number, extra: Partial<Job> = {}) =>
    job(id, { pinned: { resourceId: "a", startMs, endMs: startMs + 10 }, ...extra });
  const a = pin("a", 1), b = pin("b", 11);
  expect(kit.solve(init([a, b])).makespanMs).toBe(20);
  expect(kit.solve(init([a, pin("b", 1)], [resource("a", { capacity: 2 })])).assignments).toHaveLength(2);
  for (const jobs of [[a, pin("b", 11, { setupMs: 1 })], [pin("b", 91)], [a, pin("b", 11, { predecessors: after("a", 1) })],
    [pin("b", 0, { requiredSkills: ["absent"] })], [pin("b", 0, { durationMs: 11 })],
    [pin("b", 0, { earliestStartMs: 1 })], [pin("b", 0, { predecessors: after("x") }), job("x")]]) {
    expect(refused(() => init(jobs), "InfeasiblePin").jobId).toBe("b");
  }
  const input = init([a, b]);
  expect(kit.whatIfDelay({ ...input, jobId: "a", deltaMs: 1 })).toMatchObject({
    blockedPins: [{ jobId: "a", pin: a.pinned, reason: "releaseOrPredecessor" }],
    newlyUnscheduled: [{ jobId: "a", reason: "PinnedConflict" }], movedJobs: [], unaffectedCount: 1,
  });
  expect(kit.whatIfOutage({ ...input, resourceId: "a", startMs: 10, endMs: 11 })).toMatchObject({
    blockedPins: [{ jobId: "a", pin: a.pinned, reason: "outage" }],
    newlyUnscheduled: [{ jobId: "a", reason: "PinnedConflict" }], movedJobs: [], unaffectedCount: 1,
  });
  expect(kit.whatIfOutage({ ...input, resourceId: "a", startMs: 21, endMs: 22 }).unaffectedCount).toBe(2);
});

it("keeps evaluating a disrupted pin, its successors and the flexible dispatch without committing", () => {
  const jobs = [job("a", { priority: 2 }), job("b", {
    setupMs: 2, pinned: { resourceId: "a", startMs: 12, endMs: 22 }, predecessors: after("a"),
  }), job("c", { predecessors: after("b"), pinned: { resourceId: "a", startMs: 40, endMs: 50 } }),
  job("d", { predecessors: after("b") }), job("flex", { earliestStartMs: 15 })];
  const input = init(jobs);
  const before = kit.solve(input);
  const delay = kit.whatIfDelay({ ...input, jobId: "a", deltaMs: 1 });
  expect(delay.blockedPins).toEqual([
    { jobId: "b", pin: jobs[1]!.pinned, reason: "releaseOrPredecessor" },
    { jobId: "c", pin: jobs[2]!.pinned, reason: "predecessor" },
  ]);
  expect(delay.movedJobs).toMatchObject([{ jobId: "a", beforeStartMs: 0, afterStartMs: 22 }]);
  expect(delay.newlyUnscheduled).toEqual([
    { jobId: "b", reason: "PinnedConflict", detail: "releaseOrPredecessor" },
    { jobId: "c", reason: "PinnedConflict", detail: "predecessor" },
    { jobId: "d", reason: "BlockedByPredecessor", detail: "b" },
  ]);
  expect(delay.unaffectedCount).toBe(1);
  const outage = kit.whatIfOutage({ ...input, resourceId: "a", startMs: 10, endMs: 11 });
  expect(outage.blockedPins).toMatchObject([{ jobId: "b", reason: "outage" }, { jobId: "c", reason: "predecessor" }]);
  expect(outage.movedJobs).toMatchObject([{ jobId: "flex", beforeStartMs: 50, afterStartMs: 15 }]);
  expect(outage.newlyUnscheduled.map(u => u.jobId)).toEqual(["b", "c", "d"]);
  expect(kit.solve(input)).toEqual(before);
  expect(refused(() => kit.solve({ state: { ...input.state, jobs: [
    { ...input.state.jobs[0]!, earliestStartMs: 1 }, ...input.state.jobs.slice(1),
  ] } }), "InfeasiblePin")).toEqual({ jobId: "b", reason: "releaseOrPredecessor" });
});

it("skips small split windows and avoids manufacturing a short last visit when there is room", () => {
  const split = job("x", { durationMs: 50, splitAllowed: true, minSegmentMs: 10, setupMs: 2 });
  const availability = [{ startMs: 0, endMs: 3 }, { startMs: 10, endMs: 61 }, { startMs: 70, endMs: 71 }, { startMs: 90, endMs: 120 }];
  const solve = (j: Job, windows = availability) => kit.solve(init([j], [resource("a", { availability: windows })])).assignments[0];
  expect(solve(split)).toMatchObject({
    setupStartMs: 10, segments: [{ startMs: 12, endMs: 52 }, { startMs: 90, endMs: 100 }],
  });
  expect(solve(split, availability.slice(0, 3))?.segments).toEqual([{ startMs: 12, endMs: 61 }, { startMs: 70, endMs: 71 }]);
  expect(solve({ ...split, durationMs: 3 })?.segments).toEqual([{ startMs: 12, endMs: 15 }]);
  for (const extra of [{ minSegmentMs: -1 }, { minSegmentMs: 0 }, { splitAllowed: false }]) {
    refused(() => init([{ ...split, ...extra }]), "InvalidJob");
  }
});

it("reports skipped setup windows, workloads that need splitting, and pins across a calendar gap", () => {
  const resources = [resource("a", { setupBufferMs: 2, availability: [
    { startMs: 0, endMs: 3 }, { startMs: 10, endMs: 19 }, { startMs: 21, endMs: 30 },
  ] })];
  const setup = job("x", { durationMs: 4, setupMs: 1, splitAllowed: true });
  expect(kit.solve(init([setup], resources)).assignments[0]).toMatchObject({
    setupStartMs: 10, setupSkippedWindow: { startMs: 0, endMs: 3 }, segments: [{ startMs: 13, endMs: 17 }],
  });
  expect(kit.solve(init([{ ...setup, splitAllowed: false, durationMs: 15 }], resources)).unscheduled).toMatchObject([
    { jobId: "x", reason: "RequiresSplit", detail: expect.stringContaining("splitAllowed") },
  ]);
  expect(refused(() => init([{ ...setup, pinned: { resourceId: "a", startMs: 18, endMs: 22 } }], resources),
    "InfeasiblePin")).toEqual({ jobId: "x", reason: "availabilityGap" });
});

it("places milestones in half-open windows even when capacity is fully booked and gates successors", () => {
  const milestones = [
    job("gate", { durationMs: 0, requiredCapacity: 0, predecessors: after("work", 6), dueMs: 18 }),
    job("fixed", { durationMs: 0, requiredCapacity: 1000, pinned: { resourceId: "a", startMs: 4, endMs: 4 } }),
  ];
  const resources = [resource("a", { setupBufferMs: 1, availability: [
    { startMs: 0, endMs: 15 }, { startMs: 20, endMs: 40 },
  ] })];
  const jobs = [job("work", { durationMs: 8 }), ...milestones, job("next", { durationMs: 5, predecessors: after("gate", 2) })];
  const input = init(jobs, resources);
  const plan = kit.solve(input);
  expect(plan.assignments.map(a => [a.jobId, a.setupStartMs, a.segments, a.latenessMs])).toEqual([
    ["fixed", 4, [{ startMs: 4, endMs: 4 }], 0],
    ["gate", 20, [{ startMs: 20, endMs: 20 }], 2],
    ["next", 22, [{ startMs: 23, endMs: 28 }], 0],
    ["work", 0, [{ startMs: 1, endMs: 9 }], 0],
  ]);
  expect(plan.resourceUtilizationBps).toEqual([{ resourceId: "a", bps: 4285 }]);
  expect(kit.whatIfOutage({ ...input, resourceId: "a", startMs: 4, endMs: 5 }).blockedPins)
    .toEqual([{ jobId: "fixed", pin: milestones[1]!.pinned, reason: "outage" }]);
  expect(kit.whatIfOutage({ ...input, resourceId: "a", startMs: 3, endMs: 4 }).blockedPins).toEqual([]);
  expect(fromRows(toRows(input.state))).toEqual(input.state);
});

it("reports every unscheduled class and accounts for newly eligible jobs when a delay frees an early slot", () => {
  const input = init([job("a", { requiredSkills: ["mill", "paint"] }), job("b", { requiredCapacity: 2 }),
    job("c", { durationMs: 110, earliestStartMs: 0, dueMs: 50 }), job("d", { predecessors: after("a") }),
    job("e", { durationMs: 101 })]);
  expect(kit.solve(input).unscheduled.map(u => u.reason)).toEqual([
    "MissingSkill", "InsufficientCapacity", "MissedDeadline", "BlockedByPredecessor", "NoAvailabilityWindow",
  ]);
  const tight = init([job("big", { priority: 3, durationMs: 100 }), job("small")]);
  expect(kit.whatIfDelay({ ...tight, jobId: "big", deltaMs: 1 })).toMatchObject({
    newlyUnscheduled: [{ jobId: "big" }], newlyScheduled: [{ jobId: "small" }], movedJobs: [], unaffectedCount: 0,
  });
});

it("returns actual closed cycle paths, including a self-loop, and rejects ambiguous or missing edges", () => {
  const jobs = [job("a", { predecessors: after("z") }), job("b", { predecessors: after("c") }),
    job("z", { predecessors: after("b") }), job("c", { predecessors: after("z") })];
  const path = refused(() => init(jobs), "CycleDetected").path!;
  expect(path.at(-1)).toBe(path[0]);
  expect(path.length).toBe(4);
  for (let i = 1; i < path.length; ++i) {
    expect(jobs.find(j => j.id === path[i])!.predecessors[0]!.jobId).toBe(path[i - 1]);
  }
  expect(refused(() => init([job("a", { predecessors: after("a") })]), "CycleDetected").path).toEqual(["a", "a"]);
  refused(() => init([job("a", { predecessors: after("b") })]), "InvalidDependency");
  refused(() => init([job("a"), job("b", { predecessors: [...after("a"), ...after("a")] })]), "InvalidDependency");
});

it("commits canonical rows and sparse changes, protects stale state, and reverts by forward transition", () => {
  const { state } = init([job("x"), job("y", { predecessors: after("x", 1) })]);
  const original = canonical(state);
  const edit = { op: "upsertJob", job: job("x", { durationMs: 20 }) } as const;
  const mutation = kit.apply({ state, ctx, baseTx: "0", edits: [edit] });
  expect(mutation.diff.changedInputs.map(c => c.element.named.key)).toEqual(["x"]);
  expect(mutation.diff.recomputedDependents.map(c => c.element.named.key)).toEqual(["y", "a", "dispatch"]);
  expect(fromRows(toRows(mutation.state).reverse())).toEqual(mutation.state);
  expect(() => fromRows([...toRows(state), ...toRows(state)])).toThrow(TypeError);
  expect(() => fromRows([{ ...toRows(state)[0]!, key: "[]" }])).toThrow(TypeError);
  expect(refused(() => kit.apply({ state, ctx, baseTx: "1", edits: [edit] }), "Conflict")).toEqual({ headTx: "0" });
  refused(() => kit.apply({ state, ctx, baseTx: "0", edits: [edit, { op: "deleteJob", id: "x" }] }), "InvalidDependency");
  const reverted = kit.transition({ state: mutation.state, ctx, target: state, baseTx: "1" });
  expect(reverted.state.tx).toBe("2");
  expect(kit.fork({ state: reverted.state })).toEqual({ state });
  expect(canonical(state)).toBe(original);
});

it("fails closed at structural and arithmetic limits without trapping or mutating the engine", () => {
  const raw = loadEngine(wasm);
  expect(raw.run({ op: "init", v: 1, ctx, jobs: Array(2049).fill(job("x")) })).toMatchObject({
    code: "LimitExceeded", details: { reason: "jobs", observed: 2049, limit: 2048 },
  });
  expect(refused(() => init([], Array(257).fill(resource("a"))), "LimitExceeded")).toEqual({
    reason: "resources", observed: 257, limit: 256,
  });
  expect(refused(() => init([], [resource("a", { capacity: 1001 })]), "LimitExceeded")).toEqual({
    reason: "capacity", observed: 1001, limit: 1000,
  });
  refused(() => init([], [resource("a", { availability: [{ startMs: 1, endMs: 10 }, { startMs: 9, endMs: 15 }] })]), "InvalidResource");
  refused(() => init([job("a", { durationMs: -1 })]), "InvalidJob");
  refused(() => init([job("a", { durationMs: 0, setupMs: 1 })]), "InvalidJob");
  refused(() => init([job("a", { durationMs: 1.5 })]), "InvalidRequest");
  refused(() => init([job("a", { dueMs: -4_000_000_000_000_001 })]), "LimitExceeded");
  const { state } = init([job("a")]);
  refused(() => kit.whatIfDelay({ state, jobId: "a", deltaMs: -1 }), "InvalidRequest");
  refused(() => kit.whatIfOutage({ state, resourceId: "a", startMs: 4, endMs: 4 }), "InvalidRequest");
  refused(() => kit.solve({ state: { ...state, tx: "01" } }), "InvalidSnapshot");
  const tx = "18446744073709551615";
  refused(() => kit.apply({ state: { ...state, tx }, baseTx: tx, ctx, edits: [] }), "Overflow");
  expect(kit.validate({ state })).toEqual({ tx: "0" });
});

it("accepts the expanded job, edge and resource ceilings and diagnoses the first excess edge", () => {
  const id = (i: number) => `j${String(i).padStart(4, "0")}`;
  const jobs = Array.from({ length: 2048 }, (_, i) => job(id(i), {
    durationMs: 0, requiredCapacity: 0,
    predecessors: i < 16 ? [] : Array.from({ length: i < 32 ? 16 : 8 }, (_, k) => ({ jobId: id(i - 1 - k), lagMs: 0 })),
  }));
  const input = init(jobs);
  expect(kit.solve(input).assignments).toHaveLength(2048);
  expect(kit.whatIfDelay({ ...input, jobId: id(0), deltaMs: 0 }).unaffectedCount).toBe(2048);
  jobs[2047]!.predecessors = [...jobs[2047]!.predecessors, { jobId: id(0), lagMs: 0 }];
  expect(refused(() => init(jobs), "LimitExceeded")).toEqual({ reason: "predecessors", observed: 16385, limit: 16384 });
  expect(init([], Array.from({ length: 256 }, (_, i) => resource(`r${i}`))).state.resources).toHaveLength(256);
}, 20_000);
