import { EngineError, isPortableTzVersion } from "@mayotray/host";
import type {
  Change, Edge, EdgeConstraint, GraphContext, GraphSelector, Lineage, MutationDiff, Node, Path, Property,
  PropertyValue, Snapshot, Tx, Visit, WeightedPath,
} from "./types.js";

export const engineId = "mayotray.graph/1";
const maxI64 = 9223372036854775807n;

export function check(condition: unknown): asserts condition {
  if (!condition) throw new EngineError("EngineProtocol");
}

export function fields(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function decimal(value: unknown, min: bigint, max: bigint): value is string {
  if (typeof value !== "string" || value.length > 20 || !/^-?\d+$/.test(value)) return false;
  const integer = BigInt(value);
  return String(integer) === value && integer >= min && integer <= max;
}

export function tx(value: unknown): value is Tx {
  return decimal(value, 0n, 18446744073709551615n);
}

export function context(value: unknown): value is GraphContext {
  return fields(value, "clockMs", "seed", "timeZone", "tzVersion") &&
    value.timeZone === "UTC" && isPortableTzVersion(value.tzVersion) &&
    decimal(value.clockMs, -maxI64 - 1n, maxI64) && decimal(value.seed, 0n, maxI64);
}

export function list<T>(value: unknown, item: (entry: unknown) => entry is T): value is T[] {
  return Array.isArray(value) && value.every(item);
}

function text(value: unknown): value is string {
  return typeof value === "string";
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function propertyValue(value: unknown): value is PropertyValue {
  if (fields(value, "kind")) return value.kind === "null";
  return fields(value, "kind", "value") && (
    (value.kind === "int" && Number.isSafeInteger(value.value)) ||
    (value.kind === "text" && text(value.value)) ||
    (value.kind === "bool" && typeof value.value === "boolean")
  );
}

function property(value: unknown): value is Property {
  return fields(value, "key", "value") && text(value.key) && propertyValue(value.value);
}

export function node(value: unknown): value is Node {
  return fields(value, "id", "kind", "properties") && text(value.id) && text(value.kind) && list(value.properties, property);
}

export function edge(value: unknown): value is Edge {
  return fields(value, "id", "from", "to", "kind", "weight", "properties") &&
    text(value.id) && text(value.from) && text(value.to) && text(value.kind) &&
    (value.weight === null || integer(value.weight, 0, 2147483647)) && list(value.properties, property);
}

export function constraint(value: unknown): value is EdgeConstraint {
  return fields(value, "kind", "sourceKinds", "targetKinds", "acyclic") && text(value.kind) &&
    list(value.sourceKinds, text) && list(value.targetKinds, text) && typeof value.acyclic === "boolean";
}

export function metadata(value: unknown): value is Pick<Snapshot, "engine" | "schema" | "tx" | "ctx"> {
  return fields(value, "engine", "schema", "tx", "ctx") && value.engine === engineId &&
    value.schema === 1 && tx(value.tx) && context(value.ctx);
}

export function snapshot(value: unknown): value is Snapshot {
  if (!fields(value, "engine", "schema", "tx", "ctx", "nodes", "edges", "constraints")) return false;
  const { nodes, edges, constraints, ...meta } = value;
  return metadata(meta) && list(nodes, node) && list(edges, edge) && list(constraints, constraint);
}

function change<T>(item: (entry: unknown) => entry is T) {
  return (value: unknown): value is Change<T> =>
    fields(value, "id", "before", "after") && text(value.id) &&
    (value.before === null || item(value.before)) && (value.after === null || item(value.after)) &&
    (value.before !== null || value.after !== null);
}

function selector(value: unknown): value is GraphSelector {
  return fields(value, "element") && fields(value.element, "named") &&
    fields(value.element.named, "namespace", "key") && text(value.element.named.key) &&
    (value.element.named.namespace === "mayotray.graph.node" || value.element.named.namespace === "mayotray.graph.edge" ||
      value.element.named.namespace === "mayotray.graph.constraint");
}

export function mutationDiff(value: unknown): value is MutationDiff {
  return fields(value, "baseTx", "tx", "v", "nodes", "edges", "constraints", "changedInputs", "recomputedDependents") &&
    value.v === 1 && tx(value.baseTx) && tx(value.tx) &&
    list(value.nodes, change(node)) && list(value.edges, change(edge)) && list(value.constraints, change(constraint)) &&
    list(value.changedInputs, selector) &&
    list(value.recomputedDependents, (entry): entry is GraphSelector<"node"> =>
      selector(entry) && entry.element.named.namespace === "mayotray.graph.node");
}

function path(value: unknown): value is Path {
  return fields(value, "nodes", "edges") && list(value.nodes, text) && list(value.edges, text) &&
    value.nodes.length === value.edges.length + 1;
}

function visit(value: unknown): value is Visit {
  return fields(value, "nodeId", "distance", "path") && text(value.nodeId) && path(value.path) &&
    value.distance === value.path.edges.length && value.nodeId === value.path.nodes.at(-1);
}

export function visits(value: unknown): value is Visit[] {
  return list(value, visit);
}

export function nodeOrder(value: unknown): value is string[] {
  return list(value, text);
}

export function components(value: unknown): value is string[][] {
  return list(value, nodeOrder);
}

export function weightedPath(value: unknown): value is WeightedPath | null {
  return value === null || (fields(value, "cost", "path") && path(value.path) &&
    integer(value.cost, 0, 2147483647 * (value.path.nodes.length - 1)));
}

export function lineage(value: unknown): value is Lineage {
  return fields(value, "ancestors", "roots") && visits(value.ancestors) && visits(value.roots);
}
