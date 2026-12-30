import { canonical, compileBuild, createWasmBrainPort, MemoryStorage } from "@mayotray/host";
import { createDurableSchedule } from "@mayotray/schedule";

export async function replay(bytes: Uint8Array<ArrayBuffer>, brainWasm: WebAssembly.Module) {
  const wasm = compileBuild(bytes);
  const brain = createWasmBrainPort(brainWasm);
  const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
  const open = (storage: MemoryStorage) => createDurableSchedule({
    wasm, store: { storage, brain, doc: "shift", actor: "planner", sampleContext: () => ctx, authorize: () => true, requireBuild: true },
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
  return canonical({ plan, delay, outage, restored, start, end, stored: new TextDecoder().decode(stored) });
}
