import type { Ctx, EngineInfo, Tx } from "@mayotray/host";

export type WasmSource = WebAssembly.Module | BufferSource;
export type PlanInfo = EngineInfo & { kit: "mayotray.plan"; schema: 1 };
export type CivilDate = { year: number; month: number; day: number };
export type Weekday = "mo" | "tu" | "we" | "th" | "fr" | "sa" | "su";
export type HolidaySet = { id: string; dates: readonly CivilDate[] };
export type CalendarInput = {
  start: CivilDate;
  startHour?: number;
  hoursPerDay?: number;
  workweek?: readonly Weekday[];
  holidaySets?: readonly HolidaySet[];
  tzif?: string;
};
export type Calendar = CalendarInput & Required<Pick<CalendarInput, "startHour" | "hoursPerDay" | "workweek">>;
export type WorkDate = { date: CivilDate; hour: number };
export type Constraint =
  | { kind: "ASAP"; at?: never }
  | { kind: "SNET" | "MSO" | "FNLT" | "MFO"; at: WorkDate };
export type DependencyKind = "FS" | "SS" | "FF" | "SF";
export type DependencyInput = { from: string; kind: DependencyKind; lag?: number };
export type Dependency = DependencyInput & { lag: number };
export type Resource = { id: string; capacity: number };
export type Assignment = { resource: string; units: number };
export type TaskInput = {
  id: string;
  actualFinish?: WorkDate;
  actualStart?: WorkDate;
  assignments?: readonly Assignment[];
  constraint?: Constraint;
  delayHours?: number;
  dependencies?: readonly DependencyInput[];
  durationDays?: number;
  durationHours?: number;
  progress?: number;
};
export type Task = Omit<TaskInput, "dependencies"> &
  Required<Pick<TaskInput, "delayHours" | "durationDays" | "durationHours" | "progress">> & {
    dependencies?: readonly Dependency[];
  };
export type Snapshot = {
  engine: "mayotray.plan/1";
  schema: 1;
  tx: Tx;
  ctx: Ctx;
  calendar: Calendar;
  tasks: readonly Task[];
  resources: readonly Resource[];
};
export type Edit =
  | { op: "setCalendar"; calendar: CalendarInput }
  | { op: "upsertResource"; resource: Resource }
  | { op: "deleteResource"; id: string }
  | { op: "upsertTask"; task: TaskInput }
  | { op: "deleteTask"; id: string };

export type PlanNamespace = "mayotray.plan.task" | "mayotray.plan.resource" | "mayotray.plan.project";
export type Change = { element: { named: { namespace: PlanNamespace; key: string } } };
export type MutationDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  changedInputs: Change[];
  recomputedDependents: Change[];
};
export type Mutation = { state: Snapshot; diff: MutationDiff };

export type Instant = { hour: number; ms: string };
export type Timing = {
  id: string;
  earlyStart: Instant;
  earlyFinish: Instant;
  lateStart: Instant;
  lateFinish: Instant;
  freeFloat: number;
  totalFloat: number;
  isCritical: boolean;
};
export type Overload = {
  resource: string;
  capacity: number;
  units: number;
  startMs: string;
  endMs: string;
};
export type DrivingEdge = { from: string; kind: DependencyKind; to: string };
export type CriticalEdge = DrivingEdge;
export type Schedule = {
  conflicts: Overload[];
  criticalEdges: CriticalEdge[];
  criticalTasks: string[];
  finishMs: string;
  makespan: number;
  tasks: Timing[];
};
export type Shift = { id: string; startDelta: number; finishDelta: number };
export type ProgressChange = { id: string; before: number; after: number };
export type Comparison = {
  baseline: Schedule;
  current: Schedule;
  delayedMilestones: Shift[];
  enteredCritical: string[];
  leftCritical: string[];
  makespanDelta: number;
  progressChanges: ProgressChange[];
  shifts: Shift[];
};
