import { canonical, compileBuild, createWasmBrainPort, MemoryStorage } from "@mayotray/host";
import { createDurableSchedule, createSchedule } from "@mayotray/schedule";

export async function replay(bytes: Uint8Array<ArrayBuffer>, brainWasm: WebAssembly.Module) {
  const wasm = compileBuild(bytes);
  const brain = createWasmBrainPort(brainWasm);
  const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
  const open = (storage: MemoryStorage) => createDurableSchedule({
    wasm, store: { storage, brain, doc: "shift", actor: "planner", sampleContext: () => ctx, sampleRecordedAtMs: () => ctx.clockMs, authorize: () => true, requireBuild: true },
  });
  const storage = new MemoryStorage();
  const live = open(storage);
  await live.create({ requestId: "init" });
  const start = await live.pin();
  const job = { id: "cut", label: "Cut", durationMs: 10, priority: 1, requiredCapacity: 2, requiredSkills: ["mill"], predecessors: [] };
  await live.apply({ requestId: "dispatch", baseTx: "0", edits: [
    { op: "upsertResource", resource: { id: "bay", label: "Bay", skills: ["mill"], capacity: 2, setupBufferMs: 1,
      availability: [{ startMs: 0, endMs: 50 }] } },
    { op: "upsertJob", job },
    { op: "upsertJob", job: { ...job, id: "finish", predecessors: [{ jobId: "cut", lagMs: 1 }], dueMs: 23 } },
  ] });
  const end = await live.pin();
  const stored = storage.exportBytes();
  const cold = open(MemoryStorage.importBytes(stored));
  const slice = await cold.slice("0", end.tx, end);
  const restored = await open(new MemoryStorage()).reexecute(slice, { start, end });
  const current = await cold.snapshot();
  const plan = await cold.solve();
  const delay = await cold.whatIfDelay({ jobId: "cut", deltaMs: 2, at: end.tx });
  const outage = await cold.whatIfOutage({ resourceId: "bay", startMs: 10, endMs: 50 });
  if (restored.grade !== "re-execute" || canonical(restored.state) !== canonical(current.state) ||
      plan.makespanMs !== 23 || !delay.movedJobs[1]?.newlyLate || outage.newlyUnscheduled.length !== 2 ||
      (await cold.solve({ at: "0" })).assignments.length || canonical(await cold.pin()) !== canonical(end)) {
    throw new Error("Schedule replay diverged");
  }
  const kit = createSchedule({ wasm: bytes });
  const scenario = kit.init({ ctx, resources: [
    { id: "bay", label: "Bay", skills: ["mill"], capacity: 2, availability: [
      { startMs: 0, endMs: 3 }, { startMs: 5, endMs: 17 }, { startMs: 20, endMs: 50 },
    ] },
  ], jobs: [
    { ...job, id: "pin", durationMs: 5, pinned: { resourceId: "bay", startMs: 30, endMs: 35 } },
    { ...job, id: "visit", durationMs: 12, setupMs: 3, splitAllowed: true, minSegmentMs: 5 },
    { ...job, id: "gate", durationMs: 0, requiredCapacity: 0, predecessors: [{ jobId: "visit", lagMs: 1 }] },
  ] });
  const scenarioPlan = kit.solve(scenario);
  const conflict = kit.whatIfOutage({ ...scenario, resourceId: "bay", startMs: 33, endMs: 34 });
  if (scenarioPlan.assignments[0]?.segments[0]?.startMs !== 26 ||
      scenarioPlan.assignments[2]?.setupSkippedWindow?.endMs !== 3 ||
      conflict.blockedPins[0]?.jobId !== "pin" || conflict.newlyUnscheduled[0]?.reason !== "PinnedConflict") {
    throw new Error("Schedule scenario diverged");
  }
  return canonical({ plan, delay, outage, restored, start, end, stored: new TextDecoder().decode(stored), scenarioPlan, conflict });
}
