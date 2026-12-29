import { canonical, EngineError } from "@mayotray/host";
import type {
  Change, DiagramContext, DiagramDiff, DiagramState, Edge, Group, Node, Point, Rect, Tx,
} from "./types.js";

export const engineId = "mayotray.diagram/1";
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
  const n = BigInt(value);
  return String(n) === value && n >= min && n <= max;
}

export function tx(value: unknown): value is Tx {
  return decimal(value, 0n, 18446744073709551615n);
}

function context(value: unknown): value is DiagramContext {
  return fields(value, "clockMs", "seed", "timeZone", "tzVersion") &&
    value.timeZone === "UTC" && value.tzVersion === "2026e" &&
    decimal(value.clockMs, -maxI64 - 1n, maxI64) && decimal(value.seed, 0n, maxI64);
}

function id(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(value);
}

function label(value: unknown): value is string {
  return typeof value === "string" && /^[ -~]{1,64}$/.test(value);
}

function coordinate(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && Math.abs(value) <= 1_000_000;
}

function point(value: unknown): value is Point {
  return fields(value, "x", "y") && coordinate(value.x) && coordinate(value.y);
}

function rect(value: unknown): value is Rect {
  return fields(value, "x", "y", "width", "height") && coordinate(value.x) && coordinate(value.y) &&
    typeof value.width === "number" && Number.isSafeInteger(value.width) && value.width > 0 &&
    typeof value.height === "number" && Number.isSafeInteger(value.height) && value.height > 0 &&
    coordinate(value.x + value.width) && coordinate(value.y + value.height);
}

type Guard<T> = (value: unknown) => value is T;
type Key<T> = (item: T) => string;

function ordered<T>(value: unknown, max: number, guard: Guard<T>, key: Key<T>): value is T[] {
  if (!Array.isArray(value) || value.length > max) return false;
  let last = "";
  for (const item of value) {
    if (!guard(item) || key(item) <= last) return false;
    last = key(item);
  }
  return true;
}

export function node(value: unknown): value is Node {
  return fields(value, "nodeId", "label", "entityId", "box") && id(value.nodeId) && label(value.label) &&
    (value.entityId === null || id(value.entityId)) && rect(value.box);
}

export function edge(value: unknown): value is Edge {
  return fields(value, "edgeId", "from", "to", "label", "entityId", "points", "labelBox") &&
    id(value.edgeId) && id(value.from) && id(value.to) && (value.entityId === null || id(value.entityId)) &&
    (value.label === "" ? value.labelBox === null : label(value.label) && rect(value.labelBox)) &&
    Array.isArray(value.points) && value.points.length >= 2 && value.points.length <= 16 && value.points.every(point);
}

export function group(value: unknown): value is Group {
  return fields(value, "groupId", "label", "nodeIds", "box") && id(value.groupId) && label(value.label) &&
    ordered(value.nodeIds, 128, id, key => key) && value.nodeIds.length > 0 && rect(value.box);
}

export function metadata(value: unknown): value is Pick<DiagramState, "engine" | "schema" | "tx" | "ctx"> {
  return fields(value, "engine", "schema", "tx", "ctx") && value.engine === engineId &&
    value.schema === 1 && tx(value.tx) && context(value.ctx);
}

export function snapshot(value: unknown): value is DiagramState {
  if (!fields(value, "engine", "schema", "tx", "ctx", "nodes", "edges", "groups")) return false;
  const { nodes, edges, groups, ...meta } = value;
  return metadata(meta) && ordered(nodes, 128, node, n => n.nodeId) &&
    ordered(edges, 256, edge, e => e.edgeId) && ordered(groups, 32, group, g => g.groupId);
}

function changes<T>(value: unknown, max: number, guard: Guard<T>, key: Key<T>): value is Change<T>[] {
  return ordered(value, max, (row): row is Change<T> =>
    fields(row, "id", "before", "after") && id(row.id) &&
    (row.before === null || guard(row.before) && key(row.before) === row.id) &&
    (row.after === null || guard(row.after) && key(row.after) === row.id) &&
    canonical(row.before) !== canonical(row.after), row => row.id);
}

function reversed<T>(rows: Change<T>[]) {
  return rows.map(({ id, before, after }) => ({ id, before: after, after: before }));
}

export function mutationDiff(value: unknown, baseTx?: Tx, nextTx?: Tx): value is DiagramDiff {
  if (!fields(value, "baseTx", "tx", "v", "nodes", "edges", "groups", "changedInputs", "recomputedDependents", "inverse") ||
    value.v !== 1 || !tx(value.baseTx) || !tx(value.tx) || BigInt(value.tx) !== BigInt(value.baseTx) + 1n ||
    (baseTx !== undefined && value.baseTx !== baseTx) || (nextTx !== undefined && value.tx !== nextTx) ||
    !Array.isArray(value.recomputedDependents) || value.recomputedDependents.length !== 0) return false;
  const { nodes, edges, groups } = value;
  try {
    if (!changes(nodes, 256, node, n => n.nodeId) || !changes(edges, 512, edge, e => e.edgeId) ||
      !changes(groups, 64, group, g => g.groupId)) return false;
    const selectors = (kind: string, rows: { id: string }[]) =>
      rows.map(({ id }) => ({ element: { named: { namespace: `mayotray.diagram.${kind}`, key: id } } }));
    const expected = [...selectors("node", nodes), ...selectors("edge", edges), ...selectors("group", groups)];
    return canonical(value.changedInputs) === canonical(expected) && canonical(value.inverse) === canonical([
      { op: "restore", nodes: reversed(nodes), edges: reversed(edges), groups: reversed(groups) },
    ]);
  } catch {
    return false;
  }
}
