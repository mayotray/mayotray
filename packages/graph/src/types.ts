import type { Ctx, PortableTzVersion, Tx } from "@mayotray/host";

export type { Ctx, Tx } from "@mayotray/host";

export type WasmSource = WebAssembly.Module | BufferSource;
export type GraphContext = Ctx & { timeZone: "UTC"; tzVersion: PortableTzVersion };

export type PropertyValue =
  | { kind: "text"; value: string }
  | { kind: "int"; value: number }
  | { kind: "bool"; value: boolean }
  | { kind: "null" };
export type Property = { key: string; value: PropertyValue };
export type Node = { id: string; kind: string; properties: readonly Property[] };
export type Edge = {
  id: string;
  from: string;
  to: string;
  kind: string;
  weight: number | null;
  properties: readonly Property[];
};
export type EdgeConstraint = {
  kind: string;
  sourceKinds: readonly string[];
  targetKinds: readonly string[];
  acyclic: boolean;
};

export type NodeInput = Omit<Node, "properties"> & Partial<Pick<Node, "properties">>;
export type EdgeInput = Omit<Edge, "properties" | "weight"> & Partial<Pick<Edge, "properties" | "weight">>;
export type EdgeConstraintInput = Pick<EdgeConstraint, "kind"> & Partial<Omit<EdgeConstraint, "kind">>;
export type Edit =
  | { op: "addNode"; node: NodeInput }
  | { op: "updateNode"; node: NodeInput }
  | { op: "deleteNode"; id: string; cascade?: boolean | null }
  | { op: "addEdge"; edge: EdgeInput }
  | { op: "updateEdge"; edge: EdgeInput }
  | { op: "deleteEdge"; id: string }
  | { op: "setConstraint"; constraint: EdgeConstraintInput }
  | { op: "deleteConstraint"; kind: string };

export type Snapshot = {
  schema: 1;
  engine: "mayotray.graph/1";
  tx: Tx;
  ctx: GraphContext;
  nodes: readonly Node[];
  edges: readonly Edge[];
  constraints: readonly EdgeConstraint[];
};
export type Change<T> = { id: string; before: T | null; after: T | null };
export type GraphSelector<K extends "node" | "edge" | "constraint" = "node" | "edge" | "constraint"> = {
  element: { named: { namespace: `mayotray.graph.${K}`; key: string } };
};
export type MutationDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  nodes: readonly Change<Node>[];
  edges: readonly Change<Edge>[];
  constraints: readonly Change<EdgeConstraint>[];
  changedInputs: readonly GraphSelector[];
  recomputedDependents: readonly GraphSelector<"node">[];
};
export type Mutation = { state: Snapshot; diff: MutationDiff };

export type Direction = "downstream" | "upstream" | "both";
export type Path = { nodes: string[]; edges: string[] };
export type Visit = { nodeId: string; distance: number; path: Path };
export type WeightedPath = { cost: number; path: Path };
export type Lineage = { ancestors: Visit[]; roots: Visit[] };

export type EdgeFilter = { edgeKinds?: readonly string[] | null };
export type TraversalQuery = EdgeFilter & { nodeId: string; maxDepth: number; direction: Direction };
export type ShortestPathQuery = EdgeFilter & { from: string; to: string };
export type ImpactQuery = EdgeFilter & { nodeIds: readonly string[]; maxDepth?: number | null };
