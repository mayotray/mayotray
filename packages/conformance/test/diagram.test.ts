import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { createDiagram, createDurableDiagram, type DiagramEdit, type DiagramState, type Point, type Rect } from "@mayotray/diagram";
import { fromMermaid, toMermaid, toSceneJson, toSvg } from "@mayotray/diagram/codecs";
import { loadDiagramWasm } from "@mayotray/diagram/node";
import { canonical, compileBuild, MemoryStorage, parseCanonical, run } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { buildNativeOracle } from "./native-oracle.js";

const wasm = compileBuild(loadDiagramWasm());
const kit = createDiagram({ wasm });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const empty = kit.init({ ctx }).state;
const request = (state: DiagramState, edits: readonly DiagramEdit[]) => ({ state, baseTx: state.tx, ctx, edits });
const apply = (state: DiagramState, edits: readonly DiagramEdit[]) => kit.apply(request(state, edits));
const initial: DiagramEdit[] = [
  ...["a", "b", "c", "d", "e"].map(nodeId => ({
    op: "addNode" as const, node: { nodeId, label: `Step ${nodeId}`, entityId: "task:42" },
  })),
  ...Object.entries({ ab: "approved", ac: "check", bd: "", cd: "", de: "go" }).map(([edgeId, label]) => ({
    op: "connect" as const, edge: { edgeId, label, from: edgeId[0]!, to: edgeId[1]!, entityId: `line:${edgeId}` },
  })),
  { op: "group", group: { groupId: "finish", label: "Finish", nodeIds: ["e", "d"] } },
];
const split = (edgeId: string): DiagramEdit => ({
  op: "splitEdge", node: { nodeId: "insert", label: "Decide" }, edgeId, newEdgeId: "second",
});

function envelope(a: Point, b: Point): Rect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
}

function separated(a: Rect, b: Rect, gap: number) {
  return Math.max(b.x - a.x - a.width, a.x - b.x - b.width, b.y - a.y - a.height, a.y - b.y - b.height) >= gap;
}

function geometry(state: DiagramState) {
  const boxes = [
    ...state.nodes.map(node => node.box),
    ...state.groups.map(group => ({ ...group.box, height: 32 })),
    ...state.edges.flatMap(edge => edge.labelBox ? [edge.labelBox] : []),
  ];
  const arrows: Rect[] = [], lanes: Rect[] = [];
  for (const [i, box] of boxes.entries()) {
    expect(Object.values(box).every(Number.isSafeInteger)).toBe(true);
    expect(boxes.slice(i + 1).every(other => separated(box, other, 6))).toBe(true);
  }
  for (const { from, to, points, label, labelBox } of state.edges) {
    const source = state.nodes.find(node => node.nodeId === from)!.box;
    const target = state.nodes.find(node => node.nodeId === to)!.box;
    if (label) expect(labelBox).toMatchObject({ width: 8 * label.length + 16, height: 24 });
    const tip = points.at(-1)!, last = points.at(-2)!;
    const dx = Math.sign(tip.x - last.x), dy = Math.sign(tip.y - last.y);
    const arrow = envelope({ x: tip.x + 5 * dy, y: tip.y + 5 * dx },
      { x: tip.x - 10 * dx - 5 * dy, y: tip.y - 10 * dy - 5 * dx });
    expect(boxes.every(box => box === target || separated(arrow, box, 6))).toBe(true);
    expect(lanes.every(line => separated(arrow, line, 6))).toBe(true);
    expect(arrows.every(other => separated(arrow, other, 6))).toBe(true);
    for (let i = 1; i < points.length; i++) {
      const line = envelope(points[i - 1]!, points[i]!);
      expect((line.width > 0) !== (line.height > 0)).toBe(true);
      if (i === 1 || i === points.length - 1) expect(line.width + line.height).toBeGreaterThanOrEqual(16);
      expect(boxes.every(box => box === source && i === 1 || box === target && i === points.length - 1 ||
        separated(line, box, 6))).toBe(true);
      expect(arrows.every(other => separated(line, other, 6))).toBe(true);
      expect(lanes.every(other => (other.width === 0) !== (line.width === 0) || separated(other, line, 12))).toBe(true);
      lanes.push(line);
    }
    arrows.push(arrow);
  }
}

it("pins every unrelated box and route on each branch, join and grouped split; undo restores exact output", () => {
  const { state } = apply(empty, initial);
  geometry(state);
  const bytes = canonical(state);
  for (const { edgeId } of state.edges) {
    const input = request(state, [split(edgeId)]);
    const candidate = kit.preview(input);
    const result = kit.apply(input);
    expect(canonical(result)).toBe(canonical(candidate));
    expect(canonical(kit.apply(input))).toBe(canonical(result));
    expect(canonical(state)).toBe(bytes);
    geometry(result.state);
    expect(result.state.nodes.filter(node => node.nodeId !== "insert")).toEqual(state.nodes);
    expect(result.diff.nodes.map(row => row.id)).toEqual(["insert"]);
    expect(result.diff.edges.map(row => row.id)).toEqual([edgeId, "second"]);
    expect(result.state.edges.filter(e => ![edgeId, "second"].includes(e.edgeId)))
      .toEqual(state.edges.filter(e => e.edgeId !== edgeId));
    const mermaid = toMermaid(result.state);
    expect(toMermaid(apply(empty, fromMermaid(mermaid)).state)).toBe(mermaid);
    const undone = apply(result.state, result.diff.inverse).state;
    expect(canonical({ ...undone, tx: state.tx })).toBe(bytes);
    expect(toSvg(undone)).toBe(toSvg(state));
  }
});

it("keeps disconnected additions local and reroutes only incident edges when moving a node", () => {
  const original = apply(empty, initial).state;
  const extra = apply(original, [{ op: "addNode", node: { nodeId: "z", label: "Order" } }]);
  expect(extra.diff.edges).toEqual([]);
  expect(extra.diff.nodes.map(n => n.id)).toEqual(["z"]);
  const changed = apply(extra.state, [{ op: "updateNode", node: { nodeId: "a", label: "Order", entityId: "task:42" } }]);
  expect(changed.diff.edges).toEqual([]);
  const moved = apply(changed.state, [{ op: "moveNode", nodeId: "a", at: { x: -100, y: 128 } }]);
  expect(moved.diff.nodes.map(n => n.id)).toEqual(["a"]);
  expect(moved.diff.edges.map(e => e.id)).toEqual(["ab", "ac"]);
  geometry(moved.state);
  const removed = apply(moved.state, [{ op: "removeNode", nodeId: "d" }]);
  expect(removed.diff.edges.map(e => e.id)).toEqual(["bd", "cd", "de"]);
  expect(removed.state.groups[0]!.nodeIds).toEqual(["e"]);
  expect(toSvg(apply(removed.state, removed.diff.inverse).state)).toBe(toSvg(moved.state));
});

it("refuses a surrounded endpoint without leaking a staged edit or moving a wall", () => {
  const positions = [[0, 0], [-124, 0], [124, 0], [0, -68], [0, 68], [400, 0]] as const;
  const { state } = apply(empty, positions.map(([x, y], i) => ({
    op: "addNode", node: { nodeId: `n${i}`, label: "Wall" }, at: { x, y },
  })));
  const before = canonical(state);
  const input = request(state, [
    { op: "updateNode", node: { nodeId: "n0", label: "Source" } },
    { op: "connect", edge: { edgeId: "blocked", from: "n0", to: "n5" } },
  ]);
  for (const operation of [kit.preview, kit.apply]) {
    expect(() => operation(input)).toThrowError(expect.objectContaining({ code: "NoRoute", details: { id: "blocked" } }));
    expect(canonical(state)).toBe(before);
  }
  const reranked = apply(state, [...input.edits, { op: "relayout" }]).state;
  geometry(reranked);
  expect(apply(reranked, [{ op: "relayout" }]).diff.nodes).toEqual([]);
});

it("replays a measured split and invalidates only the affected edge binding", async () => {
  const storage = new MemoryStorage();
  const doc = "dispatch";
  const live = createDurableDiagram({ wasm, store: {
    storage, doc, actor: "editor", requireBuild: true, sampleContext: () => ctx, authorize: () => true,
    brain: createBrain({ wasm: loadBrainWasm() }),
  } });
  await live.create({ requestId: "create" });
  await live.apply({ requestId: "seed", baseTx: "0", edits: initial });
  const start = await live.pin();
  await live.apply({ requestId: "edit", baseTx: start.tx, edits: [split("de")] });
  const end = await live.pin();
  const bytes = storage.exportBytes();
  const { state, revision } = await live.reexecute(await live.slice(start.tx), { start, end });
  expect(storage.exportBytes()).toEqual(bytes);
  expect(toSceneJson(state)).toBe(canonical((await live.snapshot()).state));
  const { changes } = await live.changesSince({ tx: start.tx });
  const { diff } = changes[0]!;
  const link = createLink({ wasm: loadLinkWasm() });
  const registry = link.add(link.init(), ["ab", "de"].map(key => ({
    id: key, enabled: true, mode: "push" as const, transform: "",
    source: { doc, element: { named: { namespace: "mayotray.diagram.edge", key } } },
    target: { doc: "report", element: { named: { namespace: "summary", key } } },
  })));
  const { deliveries } = link.plan({ state: registry, sourceDoc: doc, sourceRev: revision,
    changes: [...diff.changedInputs, ...diff.recomputedDependents] });
  expect(deliveries.map(delivery => delivery.link.id)).toEqual(["de"]);
});

it("agrees byte-for-byte with native Blood for edits, inverse, replay and hostile input", () => {
  const cwd = mkdtempSync(join(tmpdir(), "mayotray-diagram-"));
  try {
    const native = buildNativeOracle(cwd, "diagram_probe", ["abi", "diagram"], `namespace mayotray.diagram_probe
pub fn main() fails { std.sys.IoError, std.Malformed } {
    provide { std.sys.Host } {
        let input = std.sys.Stdio.read_all_bytes(16777216)?.to_str()?
        for line in input.lines() {
            std.sys.Stdio.write_out(mayotray.diagram.dispatch(line))?
            std.sys.Stdio.write_out("\\n")?
        }
    }
}`);
    const { state } = apply(empty, initial);
    const frames: object[] = [
      { op: "info" }, { op: "init", ctx }, { op: "apply", ...request(empty, initial) },
      { op: "fork", state }, { op: "validate", state },
    ];
    for (const edge of state.edges) {
      const input = request(state, [split(edge.edgeId)]);
      const result = kit.apply(input);
      frames.push({ op: "preview", ...input }, { op: "apply", ...input },
        { op: "apply", ...request(result.state, result.diff.inverse) },
        { op: "transition", state: result.state, baseTx: result.state.tx, target: state, ctx });
    }
    const invalid = frames.length;
    frames.push({ op: "validate", state: { ...state, nodes: state.nodes.toReversed() } },
      { op: "apply", ...request(state, [split("missing")]) },
      { op: "apply", ...request(state, Array(513).fill({ op: "relayout" })) },
      { op: "apply", ...request(state, [{ op: "moveNode", nodeId: "a", at: { x: Number.MAX_SAFE_INTEGER, y: 0 } }]) });
    for (const points of [[], [{ x: 0, y: 0 }], [{ x: 0, y: 0 }, { x: 1, y: 1 }]]) {
      frames.push({ op: "validate", state: { ...state, edges: [{ ...state.edges[0], points }] } });
    }
    const lines = frames.map(frame => canonical({ v: 1, ...frame }));
    const replies = execFileSync(native, { input: lines.join("\n") + "\n", encoding: "utf8" }).trimEnd().split("\n");
    expect(replies).toHaveLength(lines.length);
    for (const [i, frame] of lines.entries()) {
      const actual = new TextDecoder().decode(run(wasm, new TextEncoder().encode(frame)));
      expect(actual).toBe(replies[i]);
      expect(parseCanonical(actual)).toMatchObject({ v: 1, ok: i < invalid });
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 250_000);
