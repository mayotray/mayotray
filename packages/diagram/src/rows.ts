import { canonical, parseCanonical } from "@mayotray/host";
import type { Row } from "@mayotray/host";
import { edge, group, metadata, node, snapshot } from "./protocol.js";
import type { DiagramState, Edge, Group, Node } from "./types.js";

export function toRows({ nodes, edges, groups, ...meta }: DiagramState): Row[] {
  const row = (relation: string, key: string[], body: unknown): Row => ({ relation, key: canonical(key), body: canonical(body) });
  return [
    ...edges.map(value => row("edge", [value.edgeId], value)),
    ...groups.map(value => row("group", [value.groupId], value)),
    row("meta", [], meta),
    ...nodes.map(value => row("node", [value.nodeId], value)),
  ];
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function fromRows(rows: Row[]): DiagramState {
  let meta: Pick<DiagramState, "engine" | "schema" | "tx" | "ctx"> | undefined;
  const nodes: Node[] = [], edges: Edge[] = [], groups: Group[] = [];
  for (const { relation, key, body } of rows) {
    const value = parseCanonical(body);
    if (relation === "meta" && key === "[]" && !meta && metadata(value)) meta = value;
    else if (relation === "node" && node(value) && key === canonical([value.nodeId])) nodes.push(value);
    else if (relation === "edge" && edge(value) && key === canonical([value.edgeId])) edges.push(value);
    else if (relation === "group" && group(value) && key === canonical([value.groupId])) groups.push(value);
    else throw new TypeError("Invalid diagram row");
  }
  const state = {
    ...meta,
    nodes: nodes.sort((a, b) => compare(a.nodeId, b.nodeId)),
    edges: edges.sort((a, b) => compare(a.edgeId, b.edgeId)),
    groups: groups.sort((a, b) => compare(a.groupId, b.groupId)),
  };
  if (!snapshot(state)) throw new TypeError("Missing metadata or duplicate diagram row");
  return state;
}
