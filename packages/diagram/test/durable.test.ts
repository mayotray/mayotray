import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { createDurableDiagram } from "@mayotray/diagram";
import type { DiagramContext, DiagramEdit, DiagramState, DurableKitOptions } from "@mayotray/diagram";
import { loadDiagramWasm } from "@mayotray/diagram/node";
import { compileBuild, MemoryStorage, restoreSlice, type SealedSlice } from "@mayotray/host";
import { expect, it } from "vitest";

const ctx: DiagramContext = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const bytes = loadDiagramWasm();
const wasm = compileBuild(bytes);
const brain = createBrain({ wasm: loadBrainWasm() });
const doc = "diagram/review";
const edits: DiagramEdit[] = [
  { op: "addNode", node: { nodeId: "draft", label: "Draft" } },
  { op: "addNode", node: { nodeId: "review", label: "Review" } },
  { op: "group", group: { groupId: "prep", label: "Preparation", nodeIds: ["draft", "review"] } },
];

function options(storage: MemoryStorage, overrides: Partial<DurableKitOptions> = {}): DurableKitOptions {
  return { doc, actor: "owner", storage, brain, requireBuild: true, authorize: () => true, sampleContext: () => ctx, ...overrides };
}

it("isolates authorized preview, branches and rejected writes from the receipt and commit journal", async () => {
  const storage = new MemoryStorage();
  const live = createDurableDiagram({ wasm, store: options(storage) });
  await live.create({ requestId: "create" });
  const initial = await live.head();
  const before = storage.exportBytes();
  const input = { ctx, edits, baseTx: initial.tx };
  const candidate = await live.preview(input);
  const branch = await live.branchAt(initial);
  expect((await branch.withEdits({ ctx, edits })).state).toEqual(candidate.state);
  expect(storage.exportBytes()).toEqual(before);
  const command = { requestId: "seed", ...input };
  const receipt = await live.apply(command);
  expect((await live.snapshot()).state).toEqual(candidate.state);
  expect(await live.changesSince({ tx: "0" })).toEqual({ tx: "1", changes: [{ tx: "1", diff: candidate.diff }] });
  const committed = storage.exportBytes();
  const reopened = createDurableDiagram({ wasm, store: options(MemoryStorage.importBytes(committed)) });
  expect(await reopened.apply(command)).toBe(receipt);
  expect(await reopened.preview({ ...input, at: "0" })).toEqual(candidate);
  await expect(live.preview(input)).rejects.toMatchObject({ code: "Conflict", details: { headTx: "1" } });
  await expect(live.apply({ ...command, requestId: "duplicate", baseTx: "1" })).rejects.toMatchObject({ code: "DuplicateId" });
  const denied = createDurableDiagram({ wasm, store: options(storage, { authorize: () => false }) });
  await expect(denied.preview({ ...input, at: "0" })).rejects.toMatchObject({ code: "Forbidden" });
  expect(storage.exportBytes()).toEqual(committed);
  await live.apply({ requestId: "inverse", baseTx: "1", edits: candidate.diff.inverse });
  expect((await live.snapshot()).state).toEqual({ ...(await live.snapshot({ at: "0" })).state, tx: "2" });
});

it("forwards measured builds, detached replay, archive readback, compaction and forward restoration", async () => {
  const storage = new MemoryStorage();
  const records = new Map<string, SealedSlice<DiagramState>>();
  const store = options(storage, { archive: {
    async put(key, record) { records.set(key, record); },
    async get(key) { return records.get(key) ?? null; },
  } });
  const opaque = createDurableDiagram({ wasm: new WebAssembly.Module(bytes), store });
  await expect(opaque.create({ requestId: "opaque" })).rejects.toMatchObject({ code: "BuildUnavailable" });
  const live = createDurableDiagram({ wasm, store });
  await live.create({ requestId: "create" });
  const start = await live.pin();
  await live.apply({ requestId: "seed", baseTx: "0", edits });
  const original = await live.snapshot();
  await live.apply({ requestId: "remove", baseTx: "1", edits: [{ op: "ungroup", groupId: "prep" }] });
  await live.revertTo({ requestId: "restore", baseTx: "2", tx: "1" });
  const final = await live.snapshot();
  expect(final.state).toEqual({ ...original.state, tx: "3" });
  const end = await live.pin();
  const slice = await live.slice(start.tx, end.tx, end);
  const bounds = { start, end };
  expect(await restoreSlice(slice, bounds, live.kit)).toEqual({ grade: "restore", ...final });
  const resolved = new Set<string>();
  const detached = createDurableDiagram({ wasm, store: options(new MemoryStorage(), {
    authorize: () => false,
    resolveKit(digest) { resolved.add(digest); return live.kit; },
  }) });
  await expect(live.compact("2")).rejects.toMatchObject({ code: "NotSealed" });
  const seal = await live.seal("2");
  expect(records.get(seal.key)?.builds[end.buildDigest]).toEqual(new Uint8Array(bytes));
  await live.compact("2");
  await expect(live.snapshot({ at: "1" })).rejects.toMatchObject({ code: "BelowFloor" });
  expect(await detached.reexecute(slice, bounds)).toEqual({ grade: "re-execute", ...final });
  expect(resolved).toEqual(new Set([end.buildDigest]));
});
