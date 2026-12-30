import { canonical, compileBuild, createWasmBrainPort, MemoryStorage } from "@mayotray/host";
import { createDurableQueue } from "@mayotray/queue";

export async function replay(bytes: Uint8Array<ArrayBuffer>, brainWasm: WebAssembly.Module) {
  const wasm = compileBuild(bytes);
  const brain = createWasmBrainPort(brainWasm);
  const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
  const open = (storage: MemoryStorage) => createDurableQueue({
    wasm, store: { storage, brain, doc: "desk", actor: "dispatcher", sampleContext: () => ctx, authorize: () => true, requireBuild: true },
  });
  const storage = new MemoryStorage();
  const live = open(storage);
  await live.create({ requestId: "init" });
  const start = await live.pin();
  await live.apply({ requestId: "intake", baseTx: "0", edits: [
    { op: "upsertCalendar", calendar: { id: "day", intervals: [{ startMs: 0, endMs: 10 }, { startMs: 30, endMs: 70 }] } },
    { op: "upsertPolicy", policy: { id: "p", calendarId: "day", firstResponseTargetMs: 6,
      resolutionTargetMs: 20, escalationThresholdsBps: [5000, 8000, 10000] } },
    { op: "upsertAgent", agent: { id: "desk", skills: ["billing"], maxConcurrent: 1, active: true } },
    { op: "enqueue", item: { id: "case", createdAtMs: 0, requiredSkills: ["billing"], priority: 1,
      metadata: { region: "west", channel: "web" }, slaPolicyId: "p" } },
  ] });
  await live.apply({ requestId: "assign", baseTx: "1", edits: [
    { op: "dispatch", atMs: 1, policy: { mode: "round_robin" } },
    { op: "respond", itemId: "case", atMs: 3 },
    { op: "pauseSla", itemId: "case", atMs: 4, reason: "receipt" },
    { op: "resumeSla", itemId: "case", atMs: 32 },
  ] });
  const end = await live.pin();
  const stored = storage.exportBytes();
  const cold = open(MemoryStorage.importBytes(stored));
  const slice = await cold.slice("0", end.tx, end);
  const restored = await open(new MemoryStorage()).reexecute(slice, { start, end });
  const current = await cold.snapshot();
  const plan = await cold.dispatch({ at: "1", policy: { mode: "round_robin" }, atMs: 1 });
  const sla = await cold.sla({ itemId: "case", asOfMs: 40 });
  const metrics = await cold.metrics({ asOfMs: 40 });
  if (restored.grade !== "re-execute" || canonical(restored.state) !== canonical(current.state) ||
      plan.assignments[0]?.agentId !== "desk" || current.state.cursor !== plan.cursor ||
      sla.firstResponse.elapsedActiveMs !== 3 || sla.resolution.dueAtMs !== 48 ||
      metrics.resolution.atRisk !== 1 || canonical(await cold.pin()) !== canonical(end)) {
    throw new Error("Queue replay diverged");
  }
  return canonical({ plan, sla, metrics, restored, start, end, stored: new TextDecoder().decode(stored) });
}
