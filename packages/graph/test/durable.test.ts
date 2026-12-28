import { readFileSync } from "node:fs";
import { createWasmBrainPort, MemoryStorage, parseCanonical } from "@mayotray/host";
import type { Proposal } from "@mayotray/host";
import { createDurableGraph, createGraph } from "@mayotray/graph";
import type { DurableGraph, DurableKitOptions, Edit, GraphContext } from "@mayotray/graph";
import { loadGraphWasm } from "@mayotray/graph/node";
import { expect, it, vi } from "vitest";

const wasm = new WebAssembly.Module(loadGraphWasm());
const brainUrl = new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm"));
const brainModule = new WebAssembly.Module(readFileSync(brainUrl));
const ctx: GraphContext = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const doc = "graph/friday-impact";

function open(storage: MemoryStorage, overrides: Partial<DurableKitOptions> = {}) {
  return createDurableGraph({
    wasm,
    store: {
      doc, actor: "test", storage, brain: createWasmBrainPort(brainModule),
      authorize: () => true, sampleContext: () => ctx, ...overrides,
    },
  });
}

it("rejects a valid but unrelated Wasm engine at construction", () => {
  expect(() => createGraph({ wasm: brainModule })).toThrowError(expect.objectContaining({ code: "EngineProtocol" }));
});

it("reopens Brain history after a lost reply, returning the same receipt and typed deltas before a forward restore", async () => {
  class LostReply extends MemoryStorage {
    armed = false;
    override async commit(doc: string, proposal: Proposal) {
      const decision = await super.commit(doc, proposal);
      if (this.armed && decision.kind === "committed") throw new Error("Lost reply after commit");
      return decision;
    }
    override async receipt(doc: string, id: string) {
      const receipt = await super.receipt(doc, id);
      if (this.armed && receipt) throw new Error("Receipt unavailable");
      return receipt;
    }
  }
  const storage = new LostReply();
  const graph = open(storage);
  const first = "bank", middle = "cashflow", last = "board";
  const edits: Edit[] = [
    { op: "setConstraint", constraint: { kind: "depends", acyclic: true } },
    ...[last, "\u{10000}", middle, "\uE000", first].map(id => ({ op: "addNode" as const, node: { id, kind: "asset" } })),
    { op: "addEdge", edge: { id: "posted", from: first, to: middle, kind: "depends" } },
    { op: "addEdge", edge: { id: "rollup", from: middle, to: last, kind: "depends" } },
  ];
  await graph.create({ requestId: "create" });
  await graph.apply({ requestId: "seed", baseTx: "0", edits });
  const original = await graph.read();
  expect(original.state.nodes.map(node => node.id)).toEqual([first, last, middle, "\uE000", "\u{10000}"]);
  await expect(graph.apply({ requestId: "no-cascade", baseTx: "1", edits: [{ op: "deleteNode", id: middle }] }))
    .rejects.toMatchObject({ code: "ConstraintViolation", details: { id: middle } });
  expect(await storage.receipt(doc, "no-cascade")).toBeNull();
  expect(await graph.head()).toEqual(original.revision);

  const command = { requestId: "cascade", baseTx: "1", edits: [
    { op: "deleteNode", id: middle, cascade: true },
  ] } satisfies Parameters<DurableGraph["apply"]>[0];
  storage.armed = true;
  await expect(graph.apply(command)).rejects.toMatchObject({ code: "CommitUnknown", details: { requestId: "cascade" } });

  const storedBytes = storage.exportBytes();
  const reopenedStorage = MemoryStorage.importBytes(storedBytes);
  const sampleContext = vi.fn(() => ctx);
  const reopened = open(reopenedStorage, { sampleContext });
  const receipt = await reopenedStorage.receipt(doc, command.requestId);
  expect(receipt?.tx).toBe("2");
  expect(await reopened.apply(command)).toBe(receipt?.result);
  expect(sampleContext).not.toHaveBeenCalled();
  expect(reopenedStorage.exportBytes()).toEqual(storedBytes);
  await expect(reopened.apply({ ...command, edits: [] })).rejects.toMatchObject({ code: "RequestMismatch" });
  expect(await reopened.read({ at: "1" })).toEqual(original);
  expect(await reopened.blastRadius({ nodeIds: [first] })).toEqual([]);
  expect(await reopened.blastRadius({ nodeIds: [first], at: "1" })).toMatchObject([
    { nodeId: middle, distance: 1 }, { nodeId: last, distance: 2, path: { edges: ["posted", "rollup"] } },
  ]);
  const deltas = await reopened.changesSince({ tx: "1" });
  const selector = (record: "edge" | "node", key: string) => ({ element: { named: { namespace: `mayotray.graph.${record}`, key } } });
  expect(deltas).toMatchObject({ tx: "2", changes: [{ tx: "2", diff: {
    baseTx: "1", tx: "2",
    nodes: [{ id: middle, before: { id: middle }, after: null }],
    edges: [{ id: "posted", after: null }, { id: "rollup", after: null }], constraints: [],
    changedInputs: [selector("edge", "posted"), selector("edge", "rollup"), selector("node", middle)],
    recomputedDependents: [selector("node", first), selector("node", last)],
  } }] });
  const [entry] = await reopenedStorage.range(doc, "1", "2");
  expect(entry?.patch.map(({ relation, key }) => [relation, key])).toEqual([
    ["edge", '["posted"]'], ["edge", '["rollup"]'], ["meta", "[]"], ["node", '["cashflow"]'],
  ]);

  expect(parseCanonical(await reopened.revertTo({ requestId: "restore", baseTx: "2", tx: "1" })))
    .toMatchObject({ ok: true, value: { tx: "3" } });
  expect(await reopened.upstreamLineage({ nodeIds: [last] })).toMatchObject({
    roots: [{ nodeId: first, distance: 2, path: { edges: ["rollup", "posted"] } }],
  });
  expect(await reopened.blastRadius({ nodeIds: [first], at: "2" })).toEqual([]);
  expect((await reopened.snapshot()).state).toEqual({ ...original.state, tx: "3" });
});

it("applies read authorization to both current and historical queries", async () => {
  const storage = new MemoryStorage();
  await open(storage).create({ requestId: "create" });
  const graph = open(storage, { authorize: ({ action }) => action === "head" });
  expect((await graph.head()).tx).toBe("0");
  await expect(graph.blastRadius({ nodeIds: [] })).rejects.toMatchObject({ code: "Forbidden" });
  await expect(graph.upstreamLineage({ nodeIds: [], at: "0" })).rejects.toMatchObject({ code: "Forbidden" });
});
