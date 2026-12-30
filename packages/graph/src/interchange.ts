import { HostError } from "@mayotray/host";
import type { Edge, Node, Property, PropertyValue, Snapshot } from "./types.js";

export type GraphInterchangeInput = Pick<Snapshot, "nodes" | "edges"> & { readonly directed?: boolean };
export type GraphInterchange = GraphInterchangeInput & { readonly directed: boolean };
export type GraphInterchangeErrorCode = "InvalidSyntax" | "InvalidGraph" | "UnsupportedFeature" | "LimitExceeded";

export class GraphInterchangeError extends HostError {
  declare readonly code: GraphInterchangeErrorCode;

  constructor(code: GraphInterchangeErrorCode, message: string, readonly offset?: number) {
    super(code, offset === undefined ? { message } : { message, offset });
    this.name = "GraphInterchangeError";
    this.message = message;
  }
}

export const maxNodes = 1024;
export const maxEdges = 4096;
export const maxProperties = 32;
export const maxWeight = 2147483647;
const maxBytes = 8 * 1024 * 1024;
const graphBytes = 2 * 1024 * 1024;
const encoder = new TextEncoder();

export function limit(condition: boolean, what: string) {
  if (!condition) throw new GraphInterchangeError("LimitExceeded", `${what} exceeds its interchange limit`);
}

export function requireGraph(condition: unknown, message: string): asserts condition {
  if (!condition) throw new GraphInterchangeError("InvalidGraph", message);
}

export function unsupported(message: string, offset?: number): never {
  throw new GraphInterchangeError("UnsupportedFeature", message, offset);
}

export function syntax(message: string, offset: number): never {
  throw new GraphInterchangeError("InvalidSyntax", message, offset);
}

function checkText(value: unknown, max: number, what: string): asserts value is string {
  requireGraph(typeof value === "string", `${what} must be a string`);
  limit(value.length <= max, what);
  requireGraph(value.isWellFormed(), `${what} contains invalid Unicode`);
  limit(encoder.encode(value).length <= max, what);
}

export function inputText(value: string) {
  checkText(value, maxBytes, "Interchange text");
}

export function identifier(value: unknown, what: string, max = 256): string {
  checkText(value, max, what);
  requireGraph(value.length > 0 && !/[\u0000-\u001f\u007f]/.test(value), `${what} is empty or contains a control character`);
  return value;
}

export function dictionary(value: unknown, what: string): Record<string, unknown> {
  requireGraph(value !== null && typeof value === "object" && !Array.isArray(value), `${what} must be an object`);
  return value as Record<string, unknown>;
}

export function exactInteger(text: string): number {
  requireGraph(text.length <= 17 && /^(?:0|-?[1-9][0-9]*)(?![\s\S])/.test(text), "Expected a safe decimal integer");
  const value = BigInt(text);
  requireGraph(value >= -9007199254740991n && value <= 9007199254740991n, "Integer is outside the safe range");
  return Number(value);
}

export function weight(value: unknown): Edge["weight"] {
  if (value === null) return null;
  requireGraph(typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= maxWeight,
    "Weight must be null or an integer from 0 to 2147483647");
  return value === 0 ? 0 : value;
}

function compare(a: string, b: string): number {
  for (let i = 0; i < a.length && i < b.length; i++) {
    const point = a.codePointAt(i)!;
    const delta = point - b.codePointAt(i)!;
    if (delta) return delta;
    if (point > 0xffff) i++;
  }
  return a.length - b.length;
}

type Scalar = string | number | boolean | null;

export function scalarProperties(entries: Iterable<readonly [string, unknown]>): Property[] {
  return Array.from(entries, ([key, value], i) => {
    limit(i < maxProperties, "Property count");
    if (value === null) return { key, value: { kind: "null" } };
    if (typeof value === "string") return { key, value: { kind: "text", value } };
    if (typeof value === "number") return { key, value: { kind: "int", value } };
    requireGraph(typeof value === "boolean", "Property must be a string, safe integer, boolean, or null");
    return { key, value: { kind: "bool", value } };
  });
}

export function scalarEntries(properties: readonly Property[]): [string, Scalar][] {
  return properties.map(({ key, value }) => [key, value.kind === "null" ? null : value.value]);
}

function propertyValue(raw: unknown): PropertyValue {
  const { kind, value } = dictionary(raw, "Property value");
  if (kind === "null") return { kind };
  if (kind === "text") {
    checkText(value, 4096, "Property text");
    return { kind, value };
  }
  if (kind === "int" && typeof value === "number" && Number.isSafeInteger(value)) return { kind, value: value === 0 ? 0 : value };
  if (kind === "bool" && typeof value === "boolean") return { kind, value };
  throw new GraphInterchangeError("InvalidGraph", "Invalid tagged property value");
}

function properties(input: unknown): Property[] {
  requireGraph(Array.isArray(input), "Properties must be an array");
  limit(input.length <= maxProperties, "Property count");
  const output = Array.from(input, item => {
    const { key, value } = dictionary(item, "Property");
    return { key: identifier(key, "Property key", 96), value: propertyValue(value) };
  });
  output.sort((a, b) => compare(a.key, b.key));
  requireGraph(output.every((entry, i) => i === 0 || entry.key !== output[i - 1]!.key), "Duplicate property key");
  return output;
}

type DraftEdge = Omit<Edge, "id"> & { id: string | undefined };

export function finishGraph(directed: boolean, nodes: readonly Node[], edges: readonly DraftEdge[]): GraphInterchange {
  requireGraph(typeof directed === "boolean", "Direction must be a boolean");
  requireGraph(Array.isArray(nodes) && Array.isArray(edges), "Nodes and edges must be arrays");
  limit(nodes.length <= maxNodes, "Node count");
  limit(edges.length <= maxEdges, "Edge count");
  let bytes = 0;
  const count = (entry: Node | Edge) => {
    bytes += encoder.encode(JSON.stringify(entry)).length + 1;
    limit(bytes <= graphBytes, "Graph records");
  };
  const nodeIds = new Set<string>();
  const sortedNodes = Array.from(nodes, raw => {
    dictionary(raw, "Node");
    const id = identifier(raw.id, "Node ID");
    requireGraph(!nodeIds.has(id), "Duplicate node ID");
    nodeIds.add(id);
    const node = { id, kind: identifier(raw.kind, "Node kind", 96), properties: properties(raw.properties) };
    count(node);
    return node;
  });
  const edgeIds = new Set<string>();
  for (const raw of edges) {
    dictionary(raw, "Edge");
    if (raw.id === undefined) continue;
    const id = identifier(raw.id, "Edge ID");
    requireGraph(!edgeIds.has(id), "Duplicate edge ID");
    edgeIds.add(id);
  }
  let sequence = 0;
  const sortedEdges = Array.from(edges, raw => {
    const from = identifier(raw.from, "Edge source");
    const to = identifier(raw.to, "Edge target");
    requireGraph(nodeIds.has(from) && nodeIds.has(to), "Edge endpoint does not exist");
    let { id } = raw;
    if (id === undefined) {
      do { id = `edge:${++sequence}`; } while (edgeIds.has(id));
    }
    const edge = { id, from, to, kind: identifier(raw.kind, "Edge kind", 96), weight: weight(raw.weight),
      properties: properties(raw.properties) };
    count(edge);
    return edge;
  });
  const byId = (a: Node | Edge, b: Node | Edge) => compare(a.id, b.id);
  return { directed, nodes: sortedNodes.sort(byId), edges: sortedEdges.sort(byId) };
}

export function exportGraph(input: GraphInterchangeInput): GraphInterchange {
  dictionary(input, "Graph");
  const { directed = true, nodes, edges } = input;
  requireGraph(Array.isArray(edges), "Edges must be an array");
  limit(edges.length <= maxEdges, "Edge count");
  for (const edge of edges) requireGraph(edge?.id !== undefined, "Exported edges must have IDs");
  return finishGraph(directed, nodes, edges);
}
