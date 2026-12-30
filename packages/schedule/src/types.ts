import type { Ctx, EngineInfo, Tx } from "@mayotray/host";

export const ENGINE = "mayotray.schedule/1";
export type WasmSource = WebAssembly.Module | BufferSource;
export type ScheduleInfo = EngineInfo & { kit: "mayotray.schedule"; schema: 1 };
export type Interval = { startMs: number; endMs: number };
export type Resource = {
  id: string;
  label: string;
  capacity: number;
  skills: readonly string[];
  availability: readonly Interval[];
  setupBufferMs?: number;
  costRateMinorPerHour?: number;
};
export type Predecessor = { jobId: string; lagMs: number };
export type Pin = Interval & { resourceId: string };
export type Job = {
  id: string;
  label: string;
  durationMs: number;
  requiredCapacity: number;
  requiredSkills: readonly string[];
  earliestStartMs?: number;
  dueMs?: number;
  priority: number;
  predecessors: readonly Predecessor[];
  minSegmentMs?: number;
  setupMs?: number;
  pinned?: Pin;
  splitAllowed?: boolean;
};
export type Snapshot = {
  engine: typeof ENGINE;
  schema: 1;
  tx: Tx;
  ctx: Ctx;
  jobs: readonly Job[];
  resources: readonly Resource[];
};
export type Edit =
  | { op: "upsertJob"; job: Job }
  | { op: "deleteJob"; id: string }
  | { op: "upsertResource"; resource: Resource }
  | { op: "deleteResource"; id: string };
export type Change = {
  element: { named: { namespace: `mayotray.schedule.${"job" | "resource" | "plan"}`; key: string } };
};
export type MutationDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  changedInputs: Change[];
  recomputedDependents: Change[];
};
export type Mutation = { state: Snapshot; diff: MutationDiff };
export type Assignment = {
  jobId: string;
  resourceId: string;
  segments: Interval[];
  setupSkippedWindow?: Interval;
  setupStartMs: number;
  latenessMs: number;
};
export type Unscheduled = {
  jobId: string;
  reason: "MissingSkill" | "InsufficientCapacity" | "MissedDeadline" | "BlockedByPredecessor" |
    "NoAvailabilityWindow" | "RequiresSplit" | "PinnedConflict";
  detail: string;
};
export type SchedulePlan = {
  assignments: Assignment[];
  unscheduled: Unscheduled[];
  makespanMs: number;
  totalLatenessMs: number;
  resourceUtilizationBps: { resourceId: string; bps: number }[];
};
export type Delay = { jobId: string; deltaMs: number };
export type Outage = Interval & { resourceId: string };
export type MovedJob = {
  jobId: string;
  beforeResource: string;
  afterResource: string;
  beforeStartMs: number;
  afterStartMs: number;
  beforeEndMs: number;
  afterEndMs: number;
  slipMs: number;
  newlyLate: boolean;
};
export type Cascade = {
  blockedPins: BlockedPin[];
  movedJobs: MovedJob[];
  newlyScheduled: Assignment[];
  newlyUnscheduled: Unscheduled[];
  unaffectedCount: number;
};
export type BlockedPin = { jobId: string; pin: Pin; reason: "outage" | "predecessor" | "releaseOrPredecessor" };
