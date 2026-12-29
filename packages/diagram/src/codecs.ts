import { canonical } from "@mayotray/host";
import { encodeMermaid } from "./mermaid.js";
import { snapshot } from "./protocol.js";
import { renderSvg } from "./svg.js";
import type { DiagramState } from "./types.js";

export { DiagramError, type DiagramErrorCode } from "./errors.js";
export { fromMermaid, type MermaidImportReport, type MermaidLoss } from "./mermaid.js";

function checkRows(state: DiagramState): void {
  if (!snapshot(state)) throw new TypeError("Invalid diagram snapshot");
  const { nodes, edges, groups } = state;
  const known = new Set(nodes.map(node => node.nodeId));
  for (const edge of edges) {
    if (!known.has(edge.from) || !known.has(edge.to)) throw new TypeError("Unknown edge endpoint");
  }
  for (const group of groups) {
    for (const nodeId of group.nodeIds) {
      if (!known.delete(nodeId)) throw new TypeError("Unknown or already grouped node");
    }
  }
}

export function toSceneJson(state: DiagramState): string {
  checkRows(state);
  return canonical(state);
}

export function toSvg(state: DiagramState): string {
  checkRows(state);
  return renderSvg(state);
}

export function toMermaid(state: DiagramState): string {
  checkRows(state);
  return encodeMermaid(state);
}
