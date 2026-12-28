import type { Tx } from "@mayotray/host";
import type { Change } from "@mayotray/link";

export type { Scalar } from "@mayotray/link";
export type ConfigOptions = { wasm: BufferSource | WebAssembly.Module };
export type Status = "active" | "deprecated";
export type Member = { name: string; status: Status };
export type Vocabulary = { layer: string; id: string; members: readonly Member[] };
export type ResolvedMember = { enumId: string; layer: string; member: string; status: Status };
export type SecretRef = { kind: "secret_ref"; key: string; scope: string };
export type Value =
  | { kind: "bool"; value: boolean }
  | { kind: "text" | "decimal_bps" | "i64"; value: string }
  | { kind: "enum_ref"; enumId: string; member: string }
  | SecretRef;
export type Key = {
  key: string;
  type: Value["kind"];
  enumId?: string;
  allowedValues?: readonly string[];
  flag?: boolean;
  min?: string;
  max?: string;
};
export type Assignment = { key: string; layer: string; value: Value; sealed?: boolean };
export type Snapshot = {
  engine: "mayotray.config/1";
  schema: 1;
  tx: Tx;
  layers: readonly string[];
  enums: readonly Vocabulary[];
  keys: readonly Key[];
  assignments: readonly Assignment[];
};
export type Edit =
  | { op: "setLayers"; layers: readonly string[] }
  | { op: "setEnum"; vocabulary: Vocabulary }
  | { op: "removeEnum"; layer: string; id: string }
  | { op: "setKey"; schema: Key }
  | { op: "removeKey"; key: string }
  | { op: "set"; assignment: Assignment }
  | { op: "unset"; layer: string; key: string };
export type Effective = {
  value: Value;
  winningLayer: string;
  overriddenLayers: readonly string[];
  sealedBy: string | null;
};
export type Step = {
  layer: string;
  status: "absent" | "overridden" | "winning" | "sealed" | "invalid";
  value: Value | null;
};
export type Trace = { key: string; steps: readonly Step[]; effective: Effective | null };
export type Finding = { code: string; location: string; severity: "error" | "warning" };
export type Summary = { tx: Tx; layers: number; enums: number; keys: number; flags: number; secretRefs: number };
export type ConfigChange = Change & { element: { named: { namespace: "mayotray.config"; key: string } } };
export type Delta = { key: string; before: Effective | null; after: Effective | null };
export type MutationDiff = {
  v: 1;
  tx: Tx;
  baseTx: Tx;
  changedInputs: readonly ConfigChange[];
  recomputedDependents: readonly ConfigChange[];
  effective: readonly Delta[];
};
export type Mutation = { state: Snapshot; diff: MutationDiff };
export type Impact = { keys: readonly string[]; selectors: readonly string[]; conflicts: readonly Finding[] };
export type Preview = { diff: MutationDiff; audit: readonly Finding[] };
