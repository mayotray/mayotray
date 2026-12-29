import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EngineError } from "@mayotray/host";
import { createGraph, GraphError, graphWasmUrl } from "@mayotray/graph";
import type { Edit, GraphContext, Snapshot } from "@mayotray/graph";
import { loadGraphWasm } from "@mayotray/graph/node";
import { expect, it } from "vitest";

const ctx: GraphContext = { clockMs: "-9223372036854775808", seed: "9223372036854775807", timeZone: "UTC", tzVersion: "2026e" };
const module = new WebAssembly.Module(loadGraphWasm());
const graph = createGraph({ wasm: module });
const addNode = (id: string, kind = "asset"): Edit => ({ op: "addNode", node: { id, kind } });
const addEdge = (id: string, from: string, to: string, weight: number | null = null, kind = "depends"): Edit =>
  ({ op: "addEdge", edge: { id, from, to, weight, kind } });
const init = () => graph.init({ ctx }).state;
const apply = (state: Snapshot, ...edits: Edit[]) => graph.apply({ state, baseTx: state.tx, ctx, edits });

it("loads the public asset as bytes or a compiled zero-import module", async () => {
  assert(graphWasmUrl);
  expect(graphWasmUrl.href).toBe(import.meta.resolve("@mayotray/graph/wasm/graph.wasm"));
  expect(loadGraphWasm()).toEqual(readFileSync(graphWasmUrl));
  expect(WebAssembly.Module.imports(module)).toEqual([]);
  expect(WebAssembly.Module.exports(module).map(item => item.name).sort()).toEqual([
    "__blood_last_trap_ptr", "__wasm_call_ctors", "blood_alloc", "blood_free", "mayotray_run", "memory",
  ]);
  const bytes = await new Response(loadGraphWasm()).arrayBuffer();
  expect(createGraph({ wasm: bytes }).info()).toEqual({
    abi: 1, kit: "mayotray.graph", schema: 1, hooks: [],
    capabilities: [
      "apply", "bfs", "blastRadius", "dfs", "fork", "init", "kHopNeighborhood", "shortestPath",
      "stronglyConnectedComponents", "topologicalSort", "transition", "upstreamLineage", "validate",
    ],
  });
  expect(() => createGraph({ wasm: Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0) })).toThrow(EngineError);
  expect(() => graph.blastRadius({ state: init(), nodeIds: [], op: "info" } as never)).toThrow(GraphError);
});

it("picks the first simple weighted path through a zero-cost cycle, breaking parallel-edge ties by ID", () => {
  const { state } = apply(init(), ...["source", "out", "b", "a"].map(id => addNode(id)),
    addEdge("sa", "source", "a", 0), addEdge("ab-2", "a", "b", 0), addEdge("ab-1", "a", "b", 0),
    addEdge("ba", "b", "a", 0), addEdge("ao", "a", "out", 1), addEdge("bo", "b", "out", 1));
  expect(graph.shortestPath({ state, from: "source", to: "out" })).toEqual({
    cost: 1, path: { nodes: ["source", "a", "b", "out"], edges: ["sa", "ab-1", "bo"] },
  });
  expect(graph.shortestPath({ state, from: "out", to: "source" })).toBeNull();
  expect(graph.stronglyConnectedComponents({ state })).toEqual([["a", "b"], ["out"], ["source"]]);
  expect(() => graph.topologicalSort({ state })).toThrowError(expect.objectContaining({ code: "CycleDetected" }));
  expect(() => apply(state, { op: "setConstraint", constraint: { kind: "depends", acyclic: true } }))
    .toThrowError(expect.objectContaining({ code: "CycleDetected" }));
  expect(graph.topologicalSort({ state, edgeKinds: [] })).toEqual(["a", "b", "out", "source"]);
});

it("traces multi-hop impact and upstream lineage, including the exact selected edge IDs", () => {
  const { state } = apply(init(), ...["bank", "cashflow", "board", "memo", "audit"].map(id => addNode(id)),
    addEdge("posted", "bank", "cashflow"), addEdge("summarized", "cashflow", "board"),
    addEdge("quoted", "board", "memo"), addEdge("logged", "bank", "audit", null, "observes"));
  const impact = graph.blastRadius({ state, nodeIds: ["bank", "bank"], edgeKinds: ["depends"] });
  expect(impact).toEqual([
    { nodeId: "cashflow", distance: 1, path: { nodes: ["bank", "cashflow"], edges: ["posted"] } },
    { nodeId: "board", distance: 2, path: { nodes: ["bank", "cashflow", "board"], edges: ["posted", "summarized"] } },
    { nodeId: "memo", distance: 3, path: { nodes: ["bank", "cashflow", "board", "memo"], edges: ["posted", "summarized", "quoted"] } },
  ]);
  expect(graph.blastRadius({ state, nodeIds: ["bank"], maxDepth: 1 }).map(v => v.nodeId)).toEqual(["audit", "cashflow"]);
  expect(graph.blastRadius({ state, nodeIds: ["bank"], edgeKinds: [] })).toEqual([]);
  const lineage = graph.upstreamLineage({ state, nodeIds: ["memo"] });
  expect(lineage.ancestors.map(v => v.nodeId)).toEqual(["board", "cashflow", "bank"]);
  expect(lineage.roots).toEqual([{
    nodeId: "bank", distance: 3, path: { nodes: ["memo", "board", "cashflow", "bank"], edges: ["quoted", "summarized", "posted"] },
  }]);
  expect(graph.upstreamLineage({ state, nodeIds: ["memo"], maxDepth: 2 }).roots).toEqual([]);
  const query = { state, nodeId: "bank", direction: "downstream", maxDepth: 3, edgeKinds: ["depends"] } as const;
  expect(graph.kHopNeighborhood(query)).toEqual(graph.bfs(query));
  expect(graph.dfs({ ...query, maxDepth: 2 }).map(v => v.nodeId)).toEqual(["bank", "cashflow", "board"]);
});

it("preserves decimal revisions and context, and rejects graph numbers that cannot round-trip", () => {
  const state = { ...init(), tx: "9007199254740992" };
  const next = apply(state, { op: "addNode", node: { kind: "asset", id: "balance", properties: [
    { key: "right", value: { kind: "int", value: Number.MAX_SAFE_INTEGER } },
    { key: "left", value: { kind: "int", value: Number.MIN_SAFE_INTEGER } },
  ] } });
  expect(next.state.ctx).toEqual(ctx);
  expect(graph.validate({ state: next.state })).toEqual({ tx: "9007199254740993" });
  expect(next.diff).toMatchObject({ baseTx: state.tx, tx: "9007199254740993", nodes: [{
    id: "balance", before: null, after: { properties: [
      { key: "left", value: { kind: "int", value: Number.MIN_SAFE_INTEGER } },
      { key: "right", value: { kind: "int", value: Number.MAX_SAFE_INTEGER } },
    ] },
  }] });
  expect(() => apply(next.state, { op: "updateNode", node: { kind: "asset", id: "balance", properties: [
    { key: "amount", value: { kind: "int", value: Number.MAX_SAFE_INTEGER + 1 } },
  ] } })).toThrowError(expect.objectContaining({ code: "InvalidRequest" }));
  const restored = graph.transition({ state: next.state, baseTx: next.state.tx, ctx, target: state });
  expect(restored.state).toEqual({ ...state, tx: "9007199254740994" });
  expect(graph.fork({ state: next.state }).state).toEqual({ ...next.state, tx: "0" });
});

it("keeps full package identifiers through edits, path queries and row round trips", () => {
  const from = "pkg:maven/org.example/".padEnd(250, "a") + "@1.0.0";
  const edge = "é".repeat(128);
  const { state, diff } = apply(init(), addNode(from), addNode("target"), addEdge(edge, from, "target"));
  expect(graph.fromRows(graph.toRows(state))).toEqual(state);
  expect(diff.edges[0]?.id).toBe(edge);
  expect(graph.shortestPath({ state, from, to: "target" })?.path).toEqual({ nodes: [from, "target"], edges: [edge] });
  for (const edit of [addNode(from + "x"), addEdge(edge + "x", from, "target")]) {
    expect(() => apply(state, edit)).toThrowError(expect.objectContaining({
      code: "LimitExceeded", details: { reason: "identifierBytes", observed: 257, limit: 256 },
    }));
  }
});

it("reports the first complete path over budget and distinguishes requested depth", () => {
  const nodes = Array.from({ length: 155 }, (_, i) => addNode(String(i)));
  const edges = Array.from({ length: 154 }, (_, i) => addEdge(`e${i}`, String(i), String(i + 1)));
  const { state } = apply(init(), ...nodes, ...edges);
  const query = { state, nodeIds: ["0"] };
  const limitError = (reason: string, observed: number, limit: number) =>
    expect.objectContaining({ code: "LimitExceeded", details: { reason, observed, limit } });
  expect(() => graph.blastRadius({ ...query, maxDepth: 1025 })).toThrowError(limitError("maxDepth", 1025, 1024));
  expect(() => graph.blastRadius(query)).toThrowError(limitError("pathItems", 24024, 24000));
  expect(() => graph.upstreamLineage({ state, nodeIds: ["153"] })).toThrowError(limitError("pathItems", 24022, 24000));
  expect(graph.blastRadius({ ...query, maxDepth: 153 })).toHaveLength(153);
});
