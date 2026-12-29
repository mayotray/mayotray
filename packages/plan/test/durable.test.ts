import { readFileSync } from "node:fs";
import { createWasmBrainPort, MemoryStorage, parseCanonical } from "@mayotray/host";
import { createDurablePlan, type Ctx, type Edit, type PlanStoreOptions } from "@mayotray/plan";
import { loadPlanWasm } from "@mayotray/plan/node";
import { expect, it } from "vitest";

const wasm = loadPlanWasm();
const brain = createWasmBrainPort(new WebAssembly.Module(
  readFileSync(new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm"))),
));
const ctx: Ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const date = (day: number) => ({ year: 2026, month: 3, day });
const calendar = { start: date(6) };
const storeFor = (storage: MemoryStorage): PlanStoreOptions => ({
  brain, storage, doc: "launch-plan", actor: "planner",
  sampleContext: () => ctx,
  authorize: ({ actor }) => actor === "planner",
});

it("reopens a real Brain, replays the receipt, compares actuals, forks and reverts forward", async () => {
  const storage = new MemoryStorage();
  const store = storeFor(storage);
  const plan = createDurablePlan({ wasm, store, calendar });
  const genesis = await plan.create({ requestId: "create" });
  expect(await plan.create({ requestId: "create" })).toBe(genesis);
  await expect(createDurablePlan({ wasm, store, calendar: { start: date(7) } })
    .create({ requestId: "create" })).rejects.toMatchObject({ code: "RequestMismatch" });

  const a = { id: "a", durationHours: 4, assignments: [{ resource: "crew", units: 60 }] };
  await plan.apply({
    requestId: "baseline", baseTx: "0", edits: [
      { op: "upsertTask", task: { id: "release", dependencies: [{ from: "b", kind: "FS" }, { from: "a", kind: "FS" }] } },
      { op: "upsertTask", task: a },
      { op: "upsertTask", task: { ...a, id: "b", durationHours: 8 } },
      { op: "upsertResource", resource: { id: "crew", capacity: 100 } },
    ],
  });
  const { state: baseline } = await plan.snapshot();
  const actual = {
    requestId: "actual", baseTx: "1", edits: [{
      op: "upsertTask", task: {
        ...a, progress: 100, actualStart: { date: date(6), hour: 9 }, actualFinish: { date: date(9), hour: 11 },
      },
    }] satisfies Edit[],
  };
  const receipt = await plan.apply(actual);
  const reopenedStore = storeFor(MemoryStorage.importBytes(storage.exportBytes()));
  const reopened = createDurablePlan({ wasm, store: reopenedStore, calendar });
  expect(await reopened.apply(actual)).toBe(receipt);
  expect((await reopened.read({ at: "1" })).state).toEqual(baseline);
  const named = (key: string, scope = "task") => ({ element: { named: { key, namespace: `mayotray.plan.${scope}` } } });
  expect(await reopened.changesSince({ tx: "1" })).toEqual({ tx: "2", changes: [{
    tx: "2", diff: {
      v: 1, baseTx: "1", tx: "2", changedInputs: [named("a")],
      recomputedDependents: [named("b"), named("release"), named("conflicts", "project"), named("criticalPath", "project")],
    },
  }] });
  expect(await reopened.compare({ baseline })).toMatchObject({
    makespanDelta: 2, progressChanges: [{ id: "a", before: 0, after: 100 }],
    delayedMilestones: [{ id: "release", startDelta: 2, finishDelta: 2 }],
    enteredCritical: ["a"], leftCritical: ["b"],
    baseline: { makespan: 8, criticalEdges: [{ from: "b", kind: "FS", to: "release" }] },
    current: { makespan: 10, criticalEdges: [{ from: "a", kind: "FS", to: "release" }] },
  });
  expect(await reopened.schedule({ at: "1" })).toMatchObject({
    conflicts: [{ resource: "crew", capacity: 100, units: 120, endMs: String(Date.parse("2026-03-06T13:00Z")) }],
  });
  expect(await reopened.schedule()).toMatchObject({
    conflicts: [{ resource: "crew", capacity: 100, units: 120, endMs: String(Date.parse("2026-03-06T17:00Z")) }],
  });
  expect(await reopened.drivingEdges({ at: "1" })).toEqual([{ from: "b", kind: "FS", to: "release" }]);
  expect(await reopened.drivingEdges()).toEqual([{ from: "a", kind: "FS", to: "release" }]);

  const fork = await reopened.fork({ requestId: "fork", at: "1", target: "what-if" });
  expect(parseCanonical(fork)).toMatchObject({ value: { sourceTx: "1", tx: "0" } });
  const scenario = createDurablePlan({ wasm, store: { ...reopenedStore, doc: "what-if" }, calendar });
  await scenario.apply({ requestId: "simulate", baseTx: "0", edits: [
    { op: "upsertTask", task: { ...a, delayHours: 6 } },
  ] });
  expect(await scenario.schedule()).toMatchObject({ makespan: 10 });
  expect((await reopened.read()).state.tasks[0]?.progress).toBe(100);
  await reopened.revertTo({ requestId: "restore", baseTx: "2", tx: "1" });
  expect((await reopened.read()).state).toEqual({ ...baseline, tx: "3" });
  expect(await reopened.compare({ baseline, at: "2" })).toMatchObject({ makespanDelta: 2 });
  expect(await reopened.compare({ baseline })).toMatchObject({ makespanDelta: 0 });
  const denied = createDurablePlan({ wasm, store: { ...reopenedStore, actor: "guest" }, calendar });
  await expect(denied.schedule()).rejects.toMatchObject({ code: "Forbidden" });
});
