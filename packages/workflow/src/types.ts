import type { Ctx, EngineInfo, Tx } from "@mayotray/host";

export type WasmSource = WebAssembly.Module | BufferSource;
export type WorkflowInfo = EngineInfo & { kit: "mayotray.workflow"; schema: 1 };
export type Weekday = "mo" | "tu" | "we" | "th" | "fr" | "sa" | "su";
export type BusinessWindow = { weekdays: readonly Weekday[]; startMinute: number; endMinute: number };
export type Sla = {
  durationMs: number;
  warningMs?: number;
  escalationTargets: readonly string[];
  window?: BusinessWindow;
};
export type State = { id: string } & (
  | { kind: "initial" | "intermediate"; sla?: Sla }
  | { kind: "terminal" | "cancelled"; sla?: never }
);
export type Value =
  | { kind: "integer"; value: number }
  | { kind: "boolean"; value: boolean }
  | { kind: "string"; value: string };
export type Field = { name: string; value: Value };
export type Guard = { field: string } & (
  | { op: "eq"; value: Value }
  | { op: "gt" | "gte" | "lt" | "lte"; value: Extract<Value, { kind: "integer" }> }
);
export type Quorum = {
  k: number;
  actors?: readonly string[];
  roles?: readonly string[];
  distinctFromRequester?: boolean;
};
export type Transition = {
  id: string;
  from: string;
  to: string;
  required?: readonly string[];
  guards?: readonly Guard[];
  quorum?: Quorum;
};
export type Blueprint = { id: string; states: readonly State[]; transitions: readonly Transition[] };
export type Approval = { actor: string; role?: string; atUtc: number };
export type EventInput = {
  key: string;
  transition: string;
  actor: string;
  cause: string;
  atUtc: number;
  fields?: readonly Field[];
  approvals?: readonly Approval[];
  staged?: boolean;
};
export type TransitionEvent = Required<EventInput>;
export type ApprovalStatus = "not_required" | "pending" | "approved";
export type Instance = {
  id: string;
  requester: string;
  startedUtc: number;
  enteredUtc: number;
  state: string;
  status: ApprovalStatus;
  log: readonly TransitionEvent[];
};
export type Snapshot = {
  engine: "mayotray.workflow/1";
  schema: 1;
  tx: Tx;
  ctx: Ctx;
  blueprint: Blueprint;
  instances: readonly Instance[];
};
export type Edit =
  | { op: "start"; id: string; requester: string; atUtc: number }
  | { op: "advance"; id: string; event: EventInput }
  | { op: "approve"; id: string; key: string; approval: Approval };
export type SlaCheck = {
  id: string;
  state: string;
  elapsedMs: number;
  deadlineUtc: number;
  escalationTargets: string[];
  status: "on_track" | "warning" | "breached";
};
export type Selector = "state" | "approval";
export type WorkflowRef<S extends Selector | "log" = Selector | "log"> = {
  named: { namespace: `mayotray.workflow.${S}`; key: string };
};
export type Change = { element: WorkflowRef };
export type MutationDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  changedInputs: Change[];
  recomputedDependents: Change[];
};
export type Mutation = { state: Snapshot; diff: MutationDiff };
