import {
  dictionary, exportGraph, finishGraph, inputText, limit, maxEdges, maxNodes, requireGraph, scalarEntries,
  scalarProperties, unsupported, weight,
} from "./interchange.js";
import type { GraphInterchange, GraphInterchangeInput } from "./interchange.js";
import { parseInterchangeJson } from "./interchange-json.js";
import type { Property } from "./types.js";

export { GraphInterchangeError } from "./interchange.js";
export type { GraphInterchange, GraphInterchangeErrorCode, GraphInterchangeInput } from "./interchange.js";

export function exportJgf(input: GraphInterchangeInput): string {
  const { directed, nodes, edges } = exportGraph(input);
  const annotations = (properties: readonly Property[]) => {
    const entries = scalarEntries(properties);
    const label = entries.find(([key]) => key === "label")?.[1];
    return typeof label === "string"
      ? { label, properties: Object.fromEntries(entries.filter(([key]) => key !== "label")) }
      : { properties: Object.fromEntries(entries) };
  };
  const nodeMembers = nodes.map(node => {
    const { label, properties } = annotations(node.properties);
    return `${JSON.stringify(node.id)}:${JSON.stringify({ label, metadata: { kind: node.kind, properties } })}`;
  });
  const edgeRecords = edges.map(edge => {
    const { label, properties } = annotations(edge.properties);
    return { id: edge.id, source: edge.from, target: edge.to, relation: edge.kind, label,
      metadata: { weight: edge.weight, properties } };
  });
  const result = `{"graph":{"directed":${directed},"nodes":{${nodeMembers.join(",")}},"edges":${JSON.stringify(edgeRecords)}}}\n`;
  inputText(result);
  return result;
}

function fields(record: Record<string, unknown>, names: string[]) {
  requireGraph(Object.keys(record).every(key => names.includes(key)), "Unexpected JGF field");
}

function annotations(record: Record<string, unknown>, reserved: string) {
  const metadata = Object.hasOwn(record, "metadata") ? dictionary(record.metadata, "JGF metadata") : {};
  const props = Object.hasOwn(metadata, "properties") ? dictionary(metadata.properties, "JGF properties") : {};
  if (Object.hasOwn(record, "label")) requireGraph(typeof record.label === "string", "JGF label must be a string");
  const entries = [
    ...Object.entries(props),
    ...Object.entries(metadata).filter(([key]) => key !== reserved && key !== "properties"),
    ...(Object.hasOwn(record, "label") ? [["label", record.label] as const] : []),
  ];
  return { metadata, properties: scalarProperties(entries) };
}

export function importJgf(text: string): GraphInterchange {
  inputText(text);
  const document = dictionary(parseInterchangeJson(text), "JGF document");
  if (Object.hasOwn(document, "graphs")) unsupported("JGF graph collections are not supported");
  fields(document, ["graph"]);
  const graph = dictionary(document.graph, "JGF graph");
  if (Object.hasOwn(graph, "hyperedges")) unsupported("JGF hyperedges are not supported");
  fields(graph, ["id", "label", "type", "directed", "metadata", "nodes", "edges"]);
  for (const key of ["id", "label", "type"]) {
    requireGraph(!Object.hasOwn(graph, key) || typeof graph[key] === "string", `JGF graph ${key} must be a string`);
  }
  if (Object.hasOwn(graph, "metadata")) dictionary(graph.metadata, "JGF graph metadata");
  const { directed = true, nodes = {}, edges = [] } = graph;
  requireGraph(typeof directed === "boolean", "JGF graph direction must be a boolean");
  const entries = Object.entries(dictionary(nodes, "JGF nodes"));
  limit(entries.length <= maxNodes, "Node count");
  requireGraph(Array.isArray(edges), "JGF edges must be an array");
  limit(edges.length <= maxEdges, "Edge count");
  return finishGraph(directed, entries.map(([id, value]) => {
    const record = dictionary(value, "JGF node");
    fields(record, ["label", "metadata"]);
    const { metadata, properties } = annotations(record, "kind");
    const kind = Object.hasOwn(metadata, "kind") ? metadata.kind : "node";
    requireGraph(typeof kind === "string", "JGF node kind must be a string");
    return { id, kind, properties };
  }), edges.map(value => {
    const edge = dictionary(value, "JGF edge");
    fields(edge, ["id", "source", "target", "relation", "directed", "label", "metadata"]);
    const { id, source: from, target: to, relation: kind = "edge" } = edge;
    requireGraph((id === undefined || typeof id === "string") && typeof from === "string" &&
      typeof to === "string" && typeof kind === "string", "JGF edge IDs, endpoints, and relations must be strings");
    if (Object.hasOwn(edge, "directed")) {
      requireGraph(typeof edge.directed === "boolean", "JGF edge direction must be a boolean");
      if (edge.directed !== directed) unsupported("Mixed JGF edge directions are not supported");
    }
    const { metadata, properties } = annotations(edge, "weight");
    return { id, from, to, kind, weight: weight(Object.hasOwn(metadata, "weight") ? metadata.weight : null), properties };
  }));
}
