import type { Tx } from "@mayotray/host";
import type { Change, Scalar } from "@mayotray/link";

export type { Scalar } from "@mayotray/link";
export type WasmSource = WebAssembly.Module | BufferSource;
export type PipelineOptions = { wasm: WasmSource };
export type Field = { key: string; value: Scalar };
export type Payload = readonly Field[];
export type Predicate = { field: string; op: "eq" | "ne" | "lt" | "gt" | "lte" | "gte"; value: Scalar; port: string };
export type Mapping = { key: string; source?: string; value?: Scalar | null; prefix?: string; suffix?: string };
export type Retry = { maxAttempts: number; backoffMs: number; fallbackPort?: string };
export type NodeKind = "trigger" | "transform" | "branch" | "fan_out" | "join" | "action" | "delay" | "sink";
export type Node = {
  id: string;
  kind: NodeKind;
  name?: string;
  position?: readonly number[];
  target?: string;
  method?: string;
  delayMs?: number;
  mode?: "all" | "first";
  rules?: readonly Predicate[];
  mappings?: readonly Mapping[];
  keepInput?: boolean;
  retry?: Retry;
};
export type Edge = { from: string; to: string; port?: string; input?: number };
export type Definition = { name: string; version: number; nodes: readonly Node[]; edges: readonly Edge[] };
export type HostCommand = {
  commandId: string;
  idempotencyKey: string;
  kind: "action" | "delay" | "retry";
  nodeId: string;
  target: string;
  method: string;
  payload: Payload;
  wakeAtUtc: number;
};
export type StepResult = { commandId: string; atUtc: number; ok: boolean; output?: Payload; error?: string };
export type StepStatus = "pending" | "waiting" | "completed" | "skipped" | "dead" | "blocked";
export type Step = { nodeId: string; status: StepStatus; attempts: number; output: Payload; port: string };
export type Event = {
  nodeId: string;
  atUtc: number;
  parents: readonly string[];
  input: Payload;
  port: string;
  reason: string;
  error: string;
  attempt: number;
  command: HostCommand | null;
};
export type RunStatus = "running" | "completed" | "dead" | "blocked" | "stuck";
export type DeadLetter = { nodeId: string; error: string; atUtc: number; attempts: number };
export type Run = {
  id: string;
  version: number;
  status: RunStatus;
  startedAtUtc: number;
  payload: Payload;
  results: readonly StepResult[];
  steps: readonly Step[];
  commands: readonly HostCommand[];
  trace: readonly Event[];
  deadLetters: readonly DeadLetter[];
};
export type Snapshot = {
  engine: "mayotray.pipeline/1";
  schema: 1;
  tx: Tx;
  definition: Definition | null;
  runs: readonly Run[];
};
export type StartRun = { runId: string; atUtc: number; payload: Payload };
export type Advance = { runId: string; result: StepResult };
export type Edit =
  | { op: "setDefinition"; definition: Definition }
  | ({ op: "startRun" } & StartRun)
  | ({ op: "advance" } & Advance);
export type PipelineChange = Change & { element: { named: { namespace: "mayotray.pipeline"; key: string } } };
export type MutationDiff = {
  baseTx: Tx;
  changedInputs: readonly PipelineChange[];
  recomputedDependents: readonly PipelineChange[];
  runs: readonly string[];
  tx: Tx;
  v: 1;
};
export type Mutation = { state: Snapshot; diff: MutationDiff };
export type Finding = { code: string; nodeId: string; runId: string; witness: readonly string[] };
export type Impact = { nodes: readonly string[]; sinks: readonly string[]; activeRuns: readonly string[] };
