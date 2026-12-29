import { createDiagram, DiagramError, diagramWasmUrl, type DiagramEdit, type DiagramState } from "@mayotray/diagram";
import { digest, json, preview, requireInput, wasm, type Options, type Report } from "./contract.js";

function rows({ nodes, edges, groups }: Pick<DiagramState, "nodes" | "edges" | "groups">) {
  return [
    ...nodes.map(node => ({ kind: "node", node })),
    ...edges.map(edge => ({ kind: "edge", edge })),
    ...groups.map(group => ({ kind: "group", group })),
  ];
}

function related(state: DiagramState, target: string, upstream: boolean) {
  const match = /^(?:(node|edge|group)\/)?([a-zA-Z0-9_.:-]{1,64})$/.exec(target);
  requireInput(match, "Expected --target node/ID, edge/ID, group/ID or a node ID");
  const kind = match[1] ?? "node", id = match[2]!;
  const node = kind === "node" && state.nodes.find(n => n.nodeId === id);
  const edge = kind === "edge" && state.edges.find(e => e.edgeId === id);
  const group = kind === "group" && state.groups.find(g => g.groupId === id);
  if (!node && !edge && !group) throw new DiagramError("NotFound", { id });

  const nodes = new Set(group ? group.nodeIds : [edge ? upstream ? edge.from : edge.to : id]);
  const edges = new Set(edge ? [id] : []);
  for (const current of nodes) {
    for (const route of state.edges) {
      if ((upstream ? route.to : route.from) !== current) continue;
      nodes.add(upstream ? route.from : route.to);
      edges.add(route.edgeId);
    }
  }
  return rows({
    nodes: state.nodes.filter(n => nodes.has(n.nodeId) && (upstream || n !== node)),
    edges: state.edges.filter(e => edges.has(e.edgeId) && (upstream || e !== edge)),
    groups: state.groups.filter(g => (upstream || g !== group) && g.nodeIds.some(key => nodes.has(key))),
  });
}

export function diagram(state: DiagramState, args: Options): Report {
  const kit = createDiagram({ wasm: wasm(diagramWasmUrl) });
  kit.validate({ state });
  if (args.verb === "preview") {
    const { state: next, diff } = kit.preview({ state, baseTx: state.tx, ctx: state.ctx,
      edits: [json(args.set!) as DiagramEdit] });
    return preview(state, diff, () => diagram(next, { ...args, verb: "audit" }),
      [...diff.nodes, ...diff.edges, ...diff.groups]);
  }
  if (args.verb === "trace" || args.verb === "impact") {
    const upstream = args.verb === "trace";
    return { summary: `diagram · ${upstream ? "upstream" : "downstream"} references`, digest: digest(state),
      items: related(state, args.target!, upstream) };
  }
  return { summary: `diagram · tx ${state.tx}`, digest: digest(state),
    counts: { nodes: state.nodes.length, edges: state.edges.length, groups: state.groups.length },
    items: args.verb === "inspect" ? rows(state) : [] };
}
