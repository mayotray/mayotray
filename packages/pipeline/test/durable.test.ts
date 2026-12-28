import {
  BacktestRunner, canonical, compileBuild, MemoryStorage, restoreSlice,
} from "@mayotray/host";
import type { SealedSlice } from "@mayotray/host";
import { createDurablePipeline, createPipelineKit } from "@mayotray/pipeline";
import type { Definition, Edit, MutationDiff, Snapshot } from "@mayotray/pipeline";
import { loadPipelineWasm } from "@mayotray/pipeline/node";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { expect, it } from "vitest";

const bytes = loadPipelineWasm();
const wasm = compileBuild(bytes);
const brain = createBrain({ wasm: loadBrainWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const definition: Definition = {
  name: "Fulfil orders", version: 1,
  nodes: [
    { id: "start", kind: "trigger" },
    { id: "pack", kind: "action", target: "warehouse", method: "POST" },
    { id: "end", kind: "sink" },
  ],
  edges: [{ from: "start", to: "pack" }, { from: "pack", to: "end" }],
};
const startRun = (runId: string) => ({
  op: "startRun", runId, atUtc: 100, payload: [{ key: "order", value: { kind: "text", value: runId } }],
} as const);
const advance = {
  op: "advance", runId: "z", result: { commandId: "z/pack/1/action", atUtc: 101, ok: true },
} as const;

it("round-trips shuffled sparse rows and rejects duplicate, missing, orphaned or malformed history", () => {
  const kit = createPipelineKit({ wasm });
  const initial = kit.init({ ctx });
  expect(kit.fromRows(kit.toRows(initial.state))).toEqual(initial.state);
  const { state } = kit.apply({
    ...initial, baseTx: "0", ctx, edits: [{ op: "setDefinition", definition }, startRun("z"), startRun("a"), advance],
  });
  const rows = kit.toRows(state).reverse();
  expect(kit.fromRows(rows)).toEqual(state);
  const trace = rows.find(row => row.relation === "trace")!;
  for (const corrupt of [
    [...rows, trace],
    rows.filter(row => row !== trace),
    [...rows, { ...trace, key: "[]" }],
    rows.map(row => row === trace ? { ...row, body: "{}" } : row),
    rows.map(row => row === trace ? { ...row, body: ` ${row.body}` } : row),
    rows.map(row => row.relation === "run" ? { ...row, body: canonical({ ...JSON.parse(row.body), id: "other" }) } : row),
  ]) {
    expect(() => kit.fromRows(corrupt)).toThrowError("CorruptHistory");
  }
});

it("preserves sparse appends, previews, receipts and pinned replay across cold reload, fork, revert and compaction", async () => {
  let storage = new MemoryStorage();
  const records = new Map<string, SealedSlice<Snapshot>>();
  const archive = {
    async put(key: string, record: SealedSlice<Snapshot>) { records.set(key, record); },
    async get(key: string) { return records.get(key) ?? null; },
  };
  const options = (doc = "orders") => ({
    doc, actor: "dispatcher", storage, brain, archive, requireBuild: true, authorize: () => true, sampleContext: () => ctx,
  });
  const open = (doc?: string) => createDurablePipeline({ wasm, store: options(doc) });
  const opaque = createDurablePipeline({ wasm: new WebAssembly.Module(bytes), store: options() });
  await expect(opaque.create({ requestId: "opaque" })).rejects.toMatchObject({ code: "BuildUnavailable" });
  const live = open();
  await live.create({ requestId: "create" });
  await live.apply({ requestId: "define", baseTx: "0", edits: [{ op: "setDefinition", definition }] });
  const start = await live.pin();
  const edits = [startRun("z"), startRun("a")];
  const launch = { requestId: "launch", baseTx: "1", edits, txMeta: { cause: "event" as const } };
  const before = storage.exportBytes();
  const simulated = await live.preview({ ctx, edits: [startRun("z"), advance] });
  expect(simulated.commands.map(command => command.commandId)).toEqual([advance.result.commandId]);
  expect(simulated.state.runs[0]?.commands).toEqual([]);
  const preview = await live.preview({ ctx, edits });
  expect(preview.commands.map(command => command.commandId).sort()).toEqual(["a/pack/1/action", "z/pack/1/action"]);
  expect(preview.trace).toEqual(preview.state.runs.flatMap(run => run.trace));
  const branch = await live.branchAt(await live.head());
  expect((await branch.withEdits({ ctx, edits })).state).toEqual(preview.state);
  expect(storage.exportBytes()).toEqual(before);
  const receipt = await live.apply(launch);
  const waiting = await live.snapshot();
  expect(waiting.state).toEqual(preview.state);
  expect(await live.audit()).toEqual(preview.audit);
  expect(await live.inspect()).toEqual({ tx: "2", nodes: 3, edges: 2, runs: 2, activeRuns: 2 });
  const earlier = await live.trace({ target: "run/z" });
  const finish = await live.preview({ ctx, edits: [advance] });
  expect(finish.commands).toEqual([]);
  expect(finish.trace.length).toBeGreaterThan(0);
  await live.apply({ requestId: "complete", baseTx: "2", edits: [advance], txMeta: { cause: "event" } });
  const [entry] = await storage.range("orders", "2", "3");
  expect(entry?.patch.filter(row => row.relation === "run")).toHaveLength(1);
  expect(entry?.patch.some(row => row.relation === "definition")).toBe(false);
  expect(entry?.patch.filter(row => row.relation === "trace").map(row => row.before)).toEqual(finish.trace.map(() => null));
  storage = MemoryStorage.importBytes(storage.exportBytes());
  const cold = open();
  expect(await cold.apply(launch)).toBe(receipt);
  expect(await cold.snapshot({ at: "2" })).toEqual(waiting);
  expect((await cold.snapshot()).state).toEqual(finish.state);
  expect((await cold.changesSince({ tx: "1" })).changes.map(item => item.diff)).toEqual([preview.diff, finish.diff]);
  expect(await cold.trace({ at: "2", target: "run/z" })).toEqual(earlier);
  expect(await cold.trace({ target: "run/z" })).toEqual([...earlier, ...finish.trace]);
  expect(await cold.impact({ at: "2", target: "node/pack" })).toEqual(
    cold.kit.impact({ state: waiting.state, target: "node/pack" }),
  );
  const completed = await cold.pin();
  const history = await cold.slice(start.tx, completed.tx, completed);
  const runner = await BacktestRunner.open<Snapshot, Edit, MutationDiff>(history, { start, end: completed }, () => cold.kit);
  expect(await runner.run(() => [])).toEqual({ grade: "re-decide", state: finish.state, tx: "3" });
  await cold.fork({ requestId: "copy", target: "copy", at: "2" });
  expect((await open("copy").snapshot()).state).toEqual({ ...waiting.state, tx: "0" });
  await cold.revertTo({ requestId: "revert", baseTx: "3", tx: "2" });
  const reverted = await cold.snapshot();
  expect(reverted.state).toEqual({ ...waiting.state, tx: "4" });
  const end = await cold.pin();
  const slice = await cold.slice(start.tx, end.tx, end);
  expect(await restoreSlice(slice, { start, end }, cold.kit)).toEqual({ grade: "restore", ...reverted });
  const resolved: string[] = [];
  const detached = createDurablePipeline({
    wasm, store: {
      ...options(), storage: new MemoryStorage(), authorize: () => false,
      resolveKit(digest) { resolved.push(digest); return cold.kit; },
    },
  });
  await expect(cold.compact("2")).rejects.toMatchObject({ code: "NotSealed" });
  const seal = await cold.seal("2");
  expect(records.get(seal.key)?.builds[end.buildDigest]).toEqual(new Uint8Array(bytes));
  await cold.compact("2");
  await expect(cold.snapshot({ at: "1" })).rejects.toMatchObject({ code: "BelowFloor" });
  expect(await detached.reexecute(slice, { start, end })).toEqual({ grade: "re-execute", ...reverted });
  expect(new Set(resolved)).toEqual(new Set([end.buildDigest]));
  const damaged = structuredClone(slice);
  damaged.tail[0]!.patch.pop();
  await expect(detached.reexecute(damaged, { start, end })).rejects.toMatchObject({ code: "CorruptHistory" });
});
