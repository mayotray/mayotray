import type { Ctx, PortableTzVersion, Tx } from "@mayotray/host";

export type { Ctx, Tx } from "@mayotray/host";

export type WasmSource = WebAssembly.Module | BufferSource;
export type DiagramContext = Ctx & { timeZone: "UTC"; tzVersion: PortableTzVersion };
export type Point = { x: number; y: number };
export type Rect = Point & { width: number; height: number };

export type NodeSpec = { nodeId: string; label: string; entityId?: string | null };
export type EdgeSpec = { edgeId: string; from: string; to: string; label?: string; entityId?: string | null };
export type GroupSpec = { groupId: string; label: string; nodeIds: readonly string[] };
export type Node = Required<NodeSpec> & { box: Rect };
export type Edge = Required<EdgeSpec> & { points: readonly Point[]; labelBox: Rect | null };
export type Group = GroupSpec & { box: Rect };
export type DiagramState = {
  engine: "mayotray.diagram/1";
  schema: 1;
  ctx: DiagramContext;
  tx: Tx;
  nodes: readonly Node[];
  edges: readonly Edge[];
  groups: readonly Group[];
};

export type Change<T> = { id: string; before: T | null; after: T | null };
type Changes = {
  nodes: readonly Change<Node>[];
  edges: readonly Change<Edge>[];
  groups: readonly Change<Group>[];
};
export type RestoreEdit = Changes & { op: "restore" };
export type DiagramEdit =
  | { op: "addNode"; node: NodeSpec; at?: Point }
  | { op: "updateNode"; node: NodeSpec }
  | { op: "removeNode"; nodeId: string }
  | { op: "connect"; edge: EdgeSpec }
  | { op: "disconnect"; edgeId: string }
  | { op: "splitEdge"; edgeId: string; node: NodeSpec; newEdgeId: string }
  | { op: "group"; group: GroupSpec }
  | { op: "ungroup"; groupId: string }
  | { op: "moveNode"; nodeId: string; at: Point }
  | { op: "relayout" }
  | RestoreEdit;

export type DiagramSelector = {
  element: { named: { namespace: `mayotray.diagram.${"node" | "edge" | "group"}`; key: string } };
};
export type DiagramDiff = Changes & {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  inverse: [RestoreEdit];
  changedInputs: readonly DiagramSelector[];
  recomputedDependents: readonly [];
};
export type Mutation = { state: DiagramState; diff: DiagramDiff };
