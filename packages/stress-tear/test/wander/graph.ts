import { createGraph } from "@mayotray/graph";
import type { Edge, Edit, Node, Snapshot, WeightedPath } from "@mayotray/graph";
import { loadGraphWasm } from "@mayotray/graph/node";
import { canonical } from "@mayotray/host";
import { type Scenario, type Move, same, ctx } from "./oracle.js";

function byId<T extends { id: string }>(records: Iterable<T>): T[] {
  return [...records].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function route(index: number): Edge {
  return { id: `e${index}`, from: `n${index}`, to: `n${index + 1}`, kind: "depends", weight: null, properties: [] };
}

export const graph: Scenario = {
  start(plant) {
    const module = new WebAssembly.Module(loadGraphWasm());
    const warm = createGraph({ wasm: module });
    const nodes = new Map<string, Node>();
    const edges = new Map<string, Edge>();
    let tx = 1;
    const snapshot = (): Snapshot => JSON.parse(canonical({
      schema: 1, engine: "mayotray.graph/1", ctx, tx: String(tx),
      constraints: [], nodes: byId(nodes.values()), edges: byId(edges.values()),
    }));

    const setup: Edit[] = [];
    for (const id of ["n2", "n0", "n1"]) {
      const node = { id, kind: "asset", properties: [] };
      nodes.set(id, node);
      setup.push({ op: "addNode", node });
    }
    for (const index of [1, 0]) {
      const edge = route(index);
      edges.set(edge.id, edge);
      setup.push({ op: "addEdge", edge });
    }
    let live = warm.apply({ state: warm.init({ ctx }).state, baseTx: "0", ctx, edits: setup }).state;
    let previous = snapshot();
    same("graph.initialSnapshot", live, previous);
    let pathCache: WeightedPath | null | undefined;

    function putNode(id: string, value: number): Edit {
      const node: Node = {
        id, kind: value % 2 === 0 ? "asset" : "report",
        properties: [{ key: "rank", value: { kind: "int", value } }],
      };
      const op = nodes.has(id) ? "updateNode" : "addNode";
      nodes.set(id, node);
      return { op, node };
    }

    function putEdge(edge: Edge): Edit {
      const op = edges.has(edge.id) ? "updateEdge" : "addEdge";
      edges.set(edge.id, edge);
      return { op, edge };
    }

    function removeEdge(id: string): Edit {
      edges.delete(id);
      return { op: "deleteEdge", id };
    }

    function edit([op, a, b, c]: Move): Edit {
      const id = `n${3 + a % 5}`;
      switch (op % 8) {
        case 0:
        case 1:
          return putNode(`n${a % 8}`, b);
        case 2:
        case 3:
          if (!nodes.delete(id)) return putNode(id, c);
          for (const edge of edges.values()) {
            if (edge.from === id || edge.to === id) edges.delete(edge.id);
          }
          return { op: "deleteNode", id, cascade: true };
        case 6: {
          const ids = [...edges.keys()].sort();
          if (ids.length) return removeEdge(ids[a % ids.length]!);
          return putEdge(route(a % 2));
        }
        case 7: {
          const edge = route(a % 2);
          return edges.has(edge.id) ? removeEdge(edge.id) : putEdge(edge);
        }
        default: {
          const ids = [...nodes.keys()].sort();
          return putEdge({
            id: `e${2 + a % 12}`, from: ids[b % ids.length]!, to: ids[c % ids.length]!,
            kind: (op & 8) ? "depends" : "observes", weight: (op & 16) ? null : (a + c) % 5,
            properties: [],
          });
        }
      }
    }

    return (move: Move) => {
      const change = edit(move);
      const mutation = warm.apply({ state: live, baseTx: live.tx, ctx, edits: [change] });
      live = mutation.state;
      tx += 1;
      const rebuilt = snapshot();
      const cold = createGraph({ wasm: structuredClone(module) });
      const restored = cold.transition({ state: previous, baseTx: previous.tx, ctx, target: rebuilt });
      same("graph.snapshot", live, rebuilt);
      same("graph.canonicalReload", restored.state, rebuilt);
      same("graph.diff", mutation.diff, restored.diff);
      previous = rebuilt;

      const focus = { from: "n0", to: "n2" };
      if (!plant || pathCache === undefined || change.op !== "deleteEdge") {
        pathCache = warm.shortestPath({ state: live, ...focus });
      }
      same("graph.cachedShortestPath", pathCache, cold.shortestPath({ state: rebuilt, ...focus }));

      const [op, a, b, c] = move;
      const ids = rebuilt.nodes.map(node => node.id);
      const from = ids[b % ids.length]!;
      const to = ids[c % ids.length]!;
      const edgeKinds = [null, ["depends"], ["observes"], []][(op >> 4) % 4]!;
      const path = { from, to, edgeKinds };
      same("graph.shortestPath", warm.shortestPath({ state: live, ...path }), cold.shortestPath({ state: rebuilt, ...path }));
      const query = { nodeIds: (op & 8) ? [from, to] : [from], edgeKinds, maxDepth: a % 6 };
      same("graph.blastRadius", warm.blastRadius({ state: live, ...query }), cold.blastRadius({ state: rebuilt, ...query }));
      same("graph.upstreamLineage", warm.upstreamLineage({ state: live, ...query }), cold.upstreamLineage({ state: rebuilt, ...query }));
      same("graph.stronglyConnectedComponents", warm.stronglyConnectedComponents({ state: live, edgeKinds }),
        cold.stronglyConnectedComponents({ state: rebuilt, edgeKinds }));
    };
  },
};
