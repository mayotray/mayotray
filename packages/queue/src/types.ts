import type { Ctx, EngineInfo, Tx } from "@mayotray/host";

export const ENGINE = "mayotray.queue/1";
export const ITEM_LIMIT = 4096;
export const WINDOW_LIMIT = 16384;
export type WasmSource = WebAssembly.Module | BufferSource;
export type QueueInfo = EngineInfo & { kit: "mayotray.queue"; schema: 1 };
export type Agent = {
  id: string;
  skills: readonly string[];
  maxConcurrent: number;
  active: boolean;
  weight?: number;
};
export type Interval = { startMs: number; endMs: number };
export type SlaCalendar = { id: string; intervals: readonly Interval[] };
export type SlaPolicy = {
  id: string;
  calendarId: string;
  firstResponseTargetMs: number;
  resolutionTargetMs: number;
  escalationThresholdsBps: readonly number[];
};
export type Item = {
  id: string;
  createdAtMs: number;
  priority: number;
  requiredSkills: readonly string[];
  tags?: readonly string[];
  slaPolicyId?: string;
  metadata?: Readonly<Record<string, string>>;
};
export type Pause = { startMs: number; endMs?: number; reason: string };
export type Status = "queued" | "assigned" | "paused" | "completed" | "cancelled";
export type Entry = {
  item: Item;
  status: Status;
  openedAtMs: number;
  pauses: readonly Pause[];
  agentId?: string;
  assignedAtMs?: number;
  firstResponseAtMs?: number;
  closedAtMs?: number;
  closedSla?: { firstResponse: ClosedClock; resolution: ClosedClock };
  slaCarry?: { firstResponse: ClosedClock; resolution: ClosedClock; throughMs: number };
  reassignedAtMs?: number;
  slaStartedAtMs?: number;
};
export type Snapshot = {
  engine: typeof ENGINE;
  schema: 1;
  tx: Tx;
  ctx: Ctx;
  cursor?: string;
  agents: readonly Agent[];
  calendars: readonly SlaCalendar[];
  policies: readonly SlaPolicy[];
  items: readonly Entry[];
};
export type Routing =
  | { mode: "fifo" | "priority" | "round_robin" | "least_loaded" }
  | { mode: "priority_with_aging"; agingStepMs: number; agingBoost: number };
export type Dispatch = { atMs: number; policy: Routing };
export type Action = { itemId: string; atMs: number };
export type Edit =
  | { op: "upsertAgent"; agent: Agent }
  | { op: "upsertCalendar"; calendar: SlaCalendar }
  | { op: "upsertPolicy"; policy: SlaPolicy }
  | { op: "enqueue"; item: Item }
  | ({ op: "dispatch" } & Dispatch)
  | ({ op: "pauseSla"; reason: string } & Action)
  | ({ op: "reassign"; agentId: string } & Action)
  | ({ op: "reopen"; resetSla?: boolean } & Action)
  | ({ op: "respond" | "resumeSla" | "complete" | "cancel" } & Action);
export type Change = {
  element: { named: { namespace: `mayotray.queue.${"agent" | "calendar" | "cursor" | "item" | "policy" | "report"}`; key: string } };
};
export type MutationDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  changedInputs: Change[];
  recomputedDependents: Change[];
};
export type Mutation = { state: Snapshot; diff: MutationDiff };
export type Assignment = { itemId: string; agentId: string };
export type Unassigned = { itemId: string; reason: "NoMatchingSkill" | "AllAgentsAtCapacity" | "NoActiveAgents" };
export type DispatchPlan = { assignments: Assignment[]; unassigned: Unassigned[]; cursor: string | null };
export type Clock = {
  elapsedActiveMs: number;
  remainingActiveMs: number;
  dueAtMs: number | null;
  breached: boolean;
  escalationBps: number | null;
  horizonExhausted: boolean;
};
export type ClosedClock = Pick<Clock, "elapsedActiveMs" | "remainingActiveMs"> & {
  dueAtMs?: number;
  escalationBps?: number;
};
export type Sla = { itemId: string; firstResponse: Clock; resolution: Clock };
export type Attainment = { atRisk: number; attainmentBps: number | null; breached: number; met: number; pending: number };
export type Percentiles = { count: number; p50: number | null; p95: number | null };
export type Metrics = {
  agents: { agentId: string; activeLoad: number; utilizationBps: number }[];
  depth: number;
  byPriority: { priority: number; count: number }[];
  bySkill: { skill: string; count: number }[];
  clocks: Sla[];
  firstResponse: Attainment;
  resolution: Attainment;
  waitMs: Percentiles;
  resolutionMs: Percentiles;
};
