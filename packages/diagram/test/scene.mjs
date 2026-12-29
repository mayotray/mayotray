import { canonical, compileBuild } from "@mayotray/host";
import { createDiagram } from "@mayotray/diagram";
import { fromMermaid, toMermaid, toSceneJson, toSvg } from "@mayotray/diagram/codecs";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };

export function example(wasm) {
  const diagram = createDiagram({ wasm: compileBuild(wasm) });
  const empty = diagram.init({ ctx }).state;
  const create = edits => diagram.apply({ state: empty, baseTx: "0", ctx, edits }).state;
  const nodes = { a: "Order", b: "Collect", c: "Review", d: "Pack", e: "Ship" };
  const edges = { ab: "approved", ac: "on hold", bd: "", cd: "", de: "express" };
  const before = create([
    ...Object.entries(nodes).map(([nodeId, label]) => ({ op: "addNode", node: { nodeId, label, entityId: `step:${nodeId}` } })),
    ...Object.entries(edges).map(([edgeId, label]) => ({
      op: "connect", edge: { edgeId, label, from: edgeId[0], to: edgeId[1], entityId: `leg:${edgeId}` },
    })),
    { op: "group", group: { groupId: "dispatch", label: "Fulfillment", nodeIds: ["d", "e"] } },
  ]);
  const request = { state: before, baseTx: before.tx, ctx, edits: [
    { op: "splitEdge", edgeId: "de", node: { nodeId: "x", label: "Weigh" }, newEdgeId: "xe" },
  ] };
  const { state, diff } = diagram.apply(request);
  if (toSceneJson(state) !== canonical(state)) throw new Error("Canonical scene mismatch");
  if (canonical(diagram.preview(request)) !== canonical({ state, diff })) throw new Error("Preview mismatch");
  const mermaid = toMermaid(state);
  if (toMermaid(create(fromMermaid(mermaid))) !== mermaid) throw new Error("Mermaid mismatch");
  const undo = diagram.apply({ state, baseTx: state.tx, ctx, edits: diff.inverse });
  if (toSvg(undo.state) !== toSvg(before)) throw new Error("Undo mismatch");
  return { before, state, diff, mermaid, svg: toSvg(state) };
}

export async function publish(wasm) {
  const bytes = new TextEncoder().encode(canonical(example(wasm)));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array([...new Uint8Array(digest), ...bytes]);
}
