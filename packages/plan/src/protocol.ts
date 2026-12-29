import type { Ctx } from "@mayotray/host";
import type {
  Calendar, Change, Comparison, DrivingEdge, MutationDiff, Resource, Schedule, Snapshot, Task,
} from "./types.js";

export const engineId = "mayotray.plan/1";

export function fields(value: unknown, required: readonly string[], optional: readonly string[] = []):
  value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function decimal(value: unknown, signed: boolean): value is string {
  if (typeof value !== "string" || !/^(?:0|-?[1-9][0-9]{0,19})$/.test(value)) return false;
  const n = BigInt(value);
  return String(n) === value && (signed ? BigInt.asIntN(64, n) : BigInt.asUintN(64, n)) === n;
}

export const tx = (value: unknown): value is string => decimal(value, false);
const millis = (value: unknown) => decimal(value, true);
const u32 = (value: unknown) => integer(value, 0, 0xffff_ffff);
const horizon = 2048 * 23;
const hour = (value: unknown) => integer(value, 0, horizon);
const delta = (value: unknown) => integer(value, -horizon, horizon);
const progress = (value: unknown) => integer(value, 0, 100);
export const id = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 96 && !/[^a-zA-Z0-9_.-]/.test(value);

function list(value: unknown, test: (item: unknown) => boolean): boolean {
  return Array.isArray(value) && value.every(test);
}

function date(value: unknown): boolean {
  return fields(value, ["year", "month", "day"]) && integer(value.year, -0x8000_0000, 0x7fff_ffff) &&
    integer(value.month, 1, 12) && integer(value.day, 1, 31);
}

function workDate(value: unknown): boolean {
  return fields(value, ["date", "hour"]) && date(value.date) && integer(value.hour, 0, 23);
}

function constraint(value: unknown): boolean {
  if (!fields(value, ["kind"], ["at"])) return false;
  return value.kind === "ASAP" ? !Object.hasOwn(value, "at") :
    ["SNET", "MSO", "FNLT", "MFO"].some(kind => kind === value.kind) && workDate(value.at);
}

function dependencyKind(value: unknown): boolean {
  return value === "FS" || value === "SS" || value === "FF" || value === "SF";
}

export function context(value: unknown): value is Ctx {
  return fields(value, ["clockMs", "seed", "timeZone", "tzVersion"]) &&
    millis(value.clockMs) && tx(value.seed) && typeof value.timeZone === "string" && typeof value.tzVersion === "string";
}

export function calendar(value: unknown): value is Calendar {
  return fields(value, ["start", "startHour", "hoursPerDay", "workweek"], ["holidaySets", "tzif"]) &&
    date(value.start) && integer(value.startHour, 0, 22) && integer(value.hoursPerDay, 1, 23 - value.startHour) &&
    list(value.workweek, day => ["mo", "tu", "we", "th", "fr", "sa", "su"].some(name => name === day)) &&
    (value.holidaySets === undefined || list(value.holidaySets, set =>
      fields(set, ["id", "dates"]) && typeof set.id === "string" && list(set.dates, date))) &&
    (value.tzif === undefined || typeof value.tzif === "string" && value.tzif.length <= 131072 &&
      value.tzif.length % 2 === 0 && !/[^0-9a-f]/.test(value.tzif));
}

export function resource(value: unknown): value is Resource {
  return fields(value, ["id", "capacity"]) && id(value.id) && integer(value.capacity, 1, 0xffff_ffff);
}

export function task(value: unknown): value is Task {
  return fields(value, ["id", "delayHours", "durationDays", "durationHours", "progress"],
    ["actualFinish", "actualStart", "assignments", "constraint", "dependencies"]) &&
    id(value.id) && u32(value.delayHours) && u32(value.durationDays) && u32(value.durationHours) &&
    progress(value.progress) &&
    (value.actualFinish === undefined || workDate(value.actualFinish)) &&
    (value.actualStart === undefined || workDate(value.actualStart)) &&
    (value.constraint === undefined || constraint(value.constraint)) &&
    (value.assignments === undefined || list(value.assignments, item =>
      fields(item, ["resource", "units"]) && id(item.resource) && integer(item.units, 1, 0xffff_ffff))) &&
    (value.dependencies === undefined || list(value.dependencies, item =>
      fields(item, ["from", "kind", "lag"]) && id(item.from) && dependencyKind(item.kind) &&
      integer(item.lag, -0x8000_0000, 0x7fff_ffff)));
}

export function metadata(value: unknown): value is Pick<Snapshot, "ctx" | "engine" | "schema" | "tx"> {
  return fields(value, ["ctx", "engine", "schema", "tx"]) &&
    value.engine === engineId && value.schema === 1 && tx(value.tx) && context(value.ctx);
}

export function snapshot(value: unknown): value is Snapshot {
  if (!fields(value, ["calendar", "ctx", "engine", "schema", "tx", "tasks", "resources"])) return false;
  const { calendar: workCalendar, tasks, resources, ...meta } = value;
  return metadata(meta) && calendar(workCalendar) && list(tasks, task) && list(resources, resource);
}

function change(value: unknown): value is Change {
  if (!fields(value, ["element"]) || !fields(value.element, ["named"]) ||
      !fields(value.element.named, ["namespace", "key"]) || !id(value.element.named.key)) return false;
  const { namespace } = value.element.named;
  return namespace === "mayotray.plan.task" || namespace === "mayotray.plan.resource" ||
    namespace === "mayotray.plan.project";
}

export function diff(value: unknown): value is MutationDiff {
  return fields(value, ["v", "baseTx", "tx", "changedInputs", "recomputedDependents"]) &&
    value.v === 1 && tx(value.baseTx) && tx(value.tx) && list(value.changedInputs, change) &&
    list(value.recomputedDependents, change);
}

function instant(value: unknown): boolean {
  return fields(value, ["hour", "ms"]) && hour(value.hour) && millis(value.ms);
}

function timing(value: unknown): boolean {
  return fields(value, ["id", "earlyStart", "earlyFinish", "lateStart", "lateFinish", "freeFloat", "totalFloat", "isCritical"]) &&
    id(value.id) && instant(value.earlyStart) && instant(value.earlyFinish) && instant(value.lateStart) &&
    instant(value.lateFinish) && hour(value.freeFloat) && hour(value.totalFloat) && typeof value.isCritical === "boolean";
}

export function edges(value: unknown): value is DrivingEdge[] {
  return list(value, edge => fields(edge, ["from", "kind", "to"]) &&
    id(edge.from) && dependencyKind(edge.kind) && id(edge.to));
}

export function schedule(value: unknown): value is Schedule {
  return fields(value, ["conflicts", "criticalEdges", "criticalTasks", "finishMs", "makespan", "tasks"]) &&
    hour(value.makespan) && millis(value.finishMs) && list(value.tasks, timing) && list(value.criticalTasks, id) &&
    edges(value.criticalEdges) &&
    list(value.conflicts, overload => fields(overload, ["resource", "capacity", "units", "startMs", "endMs"]) &&
      id(overload.resource) && integer(overload.capacity, 1, 0xffff_ffff) &&
      integer(overload.units, overload.capacity + 1, 2048 * 0xffff_ffff) && millis(overload.startMs) && millis(overload.endMs));
}

export function comparison(value: unknown): value is Comparison {
  const shift = (item: unknown) => fields(item, ["id", "startDelta", "finishDelta"]) &&
    id(item.id) && delta(item.startDelta) && delta(item.finishDelta);
  return fields(value, ["baseline", "current", "delayedMilestones", "enteredCritical", "leftCritical",
    "makespanDelta", "progressChanges", "shifts"]) &&
    schedule(value.baseline) && schedule(value.current) && delta(value.makespanDelta) &&
    list(value.delayedMilestones, shift) && list(value.shifts, shift) && list(value.enteredCritical, id) &&
    list(value.leftCritical, id) && list(value.progressChanges, change =>
      fields(change, ["id", "before", "after"]) && id(change.id) && progress(change.before) && progress(change.after));
}
