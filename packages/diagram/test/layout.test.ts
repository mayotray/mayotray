import assert from "node:assert/strict";
import { createDiagram, fromRows, toRows, type DiagramEdit, type DiagramState, type Rect } from "@mayotray/diagram";
import { fromMermaid, toMermaid, toSvg } from "@mayotray/diagram/codecs";
import { loadDiagramWasm } from "@mayotray/diagram/node";
import { canonical } from "@mayotray/host";
import { expect, it } from "vitest";

const kit = createDiagram({ wasm: loadDiagramWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" } as const;
const empty = kit.init({ ctx }).state;
const request = (edits: readonly DiagramEdit[], state = empty) => ({ ctx, state, baseTx: state.tx, edits });

function gap(a: Rect, b: Rect) {
  return Math.max(a.x - b.x - b.width, b.x - a.x - a.width, a.y - b.y - b.height, b.y - a.y - a.height);
}

function checkRoutes(state: DiagramState) {
  expect(kit.validate({ state })).toEqual({ tx: state.tx });
  const segments: Rect[] = [];
  for (const { from, to, points } of state.edges) {
    assert(points.length >= 2 && points.length <= 16);
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]!, b = points[i]!;
      const line = {
        x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y),
      };
      assert((line.width === 0) !== (line.height === 0));
      if (i === 1 || i === points.length - 1) assert(line.width + line.height >= 16);
      for (const node of state.nodes) {
        const touches = i === 1 && node.nodeId === from || i === points.length - 1 && node.nodeId === to;
        assert(touches ? gap(line, node.box) === 0 : gap(line, node.box) >= 6);
      }
      for (const other of segments) {
        if ((line.width === 0) === (other.width === 0)) assert(gap(line, other) >= 12);
      }
      segments.push(line);
    }
  }
}

it("routes a dense ten-layer graph from scratch with deterministic, unshared orthogonal lanes", () => {
  const edits: DiagramEdit[] = [];
  const connect = (edgeId: string, layer: number, row: number, advance: number) => {
    edits.push({ op: "connect", edge: {
      edgeId, from: `n${layer}_${row}`, to: `n${layer + 1}_${(row + advance) % 10}`,
    } });
  };
  for (let layer = 0; layer < 10; layer++) {
    for (let row = 0; row < 10; row++) {
      edits.push({ op: "addNode", node: { nodeId: `n${layer}_${row}`, label: `Service ${layer}.${row}` } });
    }
  }
  let edge = 0;
  for (let layer = 0; layer < 9; layer++) {
    for (let row = 0; row < 10; row++) {
      connect(`e${edge++}`, layer, row, 0);
      connect(`e${edge++}`, layer, row, 1);
    }
  }
  for (let c = 0; c < 40; c++) connect(`x${c}`, c % 9, c % 10, 3);
  const result = kit.apply(request(edits));
  expect(result.state.nodes).toHaveLength(100);
  expect(result.state.edges).toHaveLength(220);
  expect(canonical(kit.preview(request(edits)))).toBe(canonical(result));
  checkRoutes(result.state);
  expect(kit.apply(request(result.diff.inverse, result.state)).state).toEqual({ ...empty, tx: "2" });
});

it("expands the search without moving pinned boxes at the 256-edge limit", () => {
  const { state } = kit.apply(request(Array.from({ length: 128 }, (_, i) => ({
    op: "addNode", node: { nodeId: `n${i}`, label: `N${i}` },
  }))));
  const edges: DiagramEdit[] = Array.from({ length: 257 }, (_, i) => ({
    op: "connect", edge: {
      edgeId: `e${i}`, from: `n${Math.floor(i / 2) % 128}`, to: `n${(Math.floor(i / 2) + i % 2 + 1) % 128}`,
    },
  }));
  const result = kit.apply(request(edges.slice(0, 256), state));
  expect(result.state.nodes).toEqual(state.nodes);
  expect(result.diff.nodes).toEqual([]);
  expect(result.state.edges).toHaveLength(256);
  checkRoutes(result.state);
  expect(() => kit.apply(request(edges, state))).toThrowError(expect.objectContaining({ code: "LimitExceeded" }));
});

it("matches UTF-8 label widths across Wasm, sparse rows, SVG and canonical Mermaid", () => {
  const label = "漢".repeat(42) + "é";
  const edits = fromMermaid(`graph TD
    subgraph team["${label}"]
      B((Review))
    end
    A[${label}] -->|Café漢字🙂e\u0301| B`);
  const { state } = kit.apply(request(edits));
  expect(state.nodes[0]!.box.width).toBe(712);
  expect(state.groups[0]!.box.width).toBe(712);
  expect(state.edges[0]!.labelBox?.width).toBe(104);
  expect(fromRows(toRows(state))).toEqual(state);
  expect(toSvg(state).match(/textLength="680"/g)).toHaveLength(2);
  expect(toSvg(state)).toContain('textLength="88"');
  const text = toMermaid(state);
  expect(text).toContain('flowchart LR\n  subgraph g_team ["');
  expect(kit.apply(request(fromMermaid(text))).state).toEqual(state);
  for (const bad of [label + "x", "x".repeat(129), "a\u0085", "a\u2028", "a\u0000"]) {
    expect(() => kit.apply(request([{ op: "updateNode", node: { nodeId: "A", label: bad } }], state)))
      .toThrowError(expect.objectContaining({ code: "InvalidEdit", details: { id: "A" } }));
  }
});
