import { canonical, parseCanonical } from "@mayotray/host";
import type { Row } from "@mayotray/host";
import { constraint, edge, metadata, node } from "./protocol.js";
import type { Edge, EdgeConstraint, Node, Snapshot } from "./types.js";

function compareId(a: string, b: string): number {
  for (let i = 0; i < a.length && i < b.length; i++) {
    const point = a.codePointAt(i)!;
    const delta = point - b.codePointAt(i)!;
    if (delta) return delta;
    if (point > 0xffff) i++;
  }
  return a.length - b.length;
}

export function toRows({ nodes, edges, constraints, ...meta }: Snapshot): Row[] {
  const row = (relation: string, key: string[], body: unknown): Row => ({ relation, key: canonical(key), body: canonical(body) });
  return [
    ...constraints.map(value => row("constraint", [value.kind], value)),
    ...edges.map(value => row("edge", [value.id], value)),
    row("meta", [], meta),
    ...nodes.map(value => row("node", [value.id], value)),
  ];
}

export function fromRows(rows: Row[]): Snapshot {
  let meta: Pick<Snapshot, "engine" | "schema" | "tx" | "ctx"> | undefined;
  const nodes: Node[] = [], edges: Edge[] = [], constraints: EdgeConstraint[] = [];
  const seen = new Set<string>();
  for (const { relation, key, body } of rows) {
    const rowId = canonical([relation, key]);
    if (seen.has(rowId)) throw new TypeError("Duplicate graph row");
    seen.add(rowId);
    const value = parseCanonical(body);
    if (relation === "meta" && key === "[]" && metadata(value)) meta = value;
    else if (relation === "node" && node(value) && key === canonical([value.id])) nodes.push(value);
    else if (relation === "edge" && edge(value) && key === canonical([value.id])) edges.push(value);
    else if (relation === "constraint" && constraint(value) && key === canonical([value.kind])) constraints.push(value);
    else throw new TypeError("Invalid graph row");
  }
  if (!meta) throw new TypeError("Missing graph metadata");
  const byId = (a: { id: string }, b: { id: string }) => compareId(a.id, b.id);
  return {
    ...meta, nodes: nodes.sort(byId), edges: edges.sort(byId),
    constraints: constraints.sort((a, b) => compareId(a.kind, b.kind)),
  };
}
