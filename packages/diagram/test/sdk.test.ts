import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createDiagram, DiagramError, diagramWasmUrl, fromRows, toRows } from "@mayotray/diagram";
import type { DiagramContext, DiagramEdit } from "@mayotray/diagram";
import { loadDiagramWasm } from "@mayotray/diagram/node";
import { canonical, EngineError } from "@mayotray/host";
import { expect, it } from "vitest";

const ctx: DiagramContext = { clockMs: "-1", seed: "42", timeZone: "UTC", tzVersion: "2026e" };
const bytes = loadDiagramWasm();
const wasm = new WebAssembly.Module(bytes);
const kit = createDiagram({ wasm });
const edits: DiagramEdit[] = [
  { op: "addNode", node: { nodeId: "b", label: "Review", entityId: "task:review" } },
  { op: "addNode", node: { nodeId: "A", label: "Draft" } },
  { op: "connect", edge: { edgeId: "ab", from: "A", to: "b" } },
];

it("loads a browser-compatible ABI v1 asset from bytes or a compiled module", () => {
  assert(diagramWasmUrl);
  expect(diagramWasmUrl.href).toBe(import.meta.resolve("@mayotray/diagram/wasm/diagram.wasm"));
  expect(bytes).toEqual(readFileSync(diagramWasmUrl));
  expect(WebAssembly.Module.imports(wasm)).toEqual([]);
  expect(WebAssembly.Module.exports(wasm).map(item => item.name).sort()).toEqual([
    "__blood_last_trap_ptr", "__wasm_call_ctors", "blood_alloc", "blood_free", "mayotray_run", "memory",
  ]);
  expect(createDiagram({ wasm: bytes }).info()).toEqual({
    abi: 1, schema: 1, kit: "mayotray.diagram", hooks: [],
    capabilities: ["apply", "fork", "init", "preview", "transition", "validate"],
  });
  expect(kit.init({ ctx, names: [] })).toEqual(createDiagram({ wasm: bytes }).init({ ctx }));
  expect(() => createDiagram({ wasm: Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0) })).toThrow(EngineError);
});

it("checks reversible native diffs, exact selector order and transaction strings beyond safe integers", () => {
  const state = { ...kit.init({ ctx }).state, tx: "9007199254740992" };
  const input = { state, ctx, baseTx: state.tx, edits };
  const original = canonical(input);
  const result = kit.preview(input);
  expect(result).toEqual(kit.apply(input));
  expect(canonical(input)).toBe(original);
  expect(kit.validate({ state: result.state })).toEqual({ tx: "9007199254740993" });
  const { diff } = result;
  expect(kit.validateDiff(diff, state.tx, result.state.tx)).toBe(true);
  expect(kit.validateDiff(diff, "0", "1")).toBe(false);
  expect(kit.validateDiff({ ...diff, changedInputs: diff.changedInputs.toReversed() })).toBe(false);
  expect(kit.validateDiff({ ...diff, inverse: [{ ...diff.inverse[0], edges: [] }] })).toBe(false);
  const next = { state: result.state, ctx, baseTx: result.state.tx };
  const inverse = kit.apply({ ...next, edits: diff.inverse });
  expect(inverse.state).toEqual({ ...state, tx: "9007199254740994" });
  expect(kit.transition({ ...next, target: state })).toEqual(inverse);
  expect(kit.fork({ state: result.state }).state).toEqual({ ...result.state, tx: "0" });
});

it("round trips sparse canonical rows and rejects wrong keys, missing metadata and duplicates", () => {
  const { state } = kit.apply({ ...kit.init({ ctx }), ctx, baseTx: "0", edits });
  const rows = toRows(state);
  expect(rows).toEqual(kit.toRows(state));
  expect(rows.map(row => [row.relation, row.key])).toEqual([
    ["edge", '["ab"]'], ["meta", "[]"], ["node", '["A"]'], ["node", '["b"]'],
  ]);
  expect(fromRows(rows.toReversed())).toEqual(state);
  expect(() => kit.fromRows([...rows, rows[0]!])).toThrow(TypeError);
  expect(() => fromRows([{ ...rows[0]!, key: '["x"]' }, ...rows.slice(1)])).toThrow(TypeError);
  expect(() => fromRows(rows.filter(row => row.relation !== "meta"))).toThrow(TypeError);
});

it("keeps refusals typed and blocks envelope overrides and noncanonical values", () => {
  const { state } = kit.init({ ctx });
  expect(() => kit.preview({ state, ctx, baseTx: "1", edits }))
    .toThrowError(expect.objectContaining({ code: "Conflict", details: { headTx: "0" } }));
  expect(() => kit.validate({ state, op: "info" } as never)).toThrow(DiagramError);
  expect(() => kit.init({ ctx, names: ["x"] } as never)).toThrow(DiagramError);
  expect(() => kit.apply({ state, ctx, baseTx: "0", edits: [
    { op: "addNode", node: { nodeId: "a", label: "A" }, at: { x: 0.5, y: 0 } },
  ] })).toThrowError(expect.objectContaining({ code: "InvalidRequest" }));
});
