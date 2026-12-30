import { EngineError } from "@mayotray/host";
import { ENGINE } from "./types.js";
import type { Assignment, BlockedPin, Cascade, Job, MutationDiff, Resource, SchedulePlan, Snapshot, Unscheduled } from "./types.js";

export function check(condition: unknown): asserts condition {
  if (!condition) throw new EngineError("EngineProtocol");
}

export function fields(v: unknown, required: string[], optional: string[] = []): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) && required.every(k => Object.hasOwn(v, k)) &&
    Object.keys(v).every(k => required.includes(k) || optional.includes(k));
}

export function tx(v: unknown): v is string {
  return typeof v === "string" && /^(?:0|[1-9]\d{0,19})$/.test(v) && BigInt(v) <= 0xffff_ffff_ffff_ffffn;
}

export const id = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9_.-]{1,96}$/.test(v);
export const integer = (v: unknown, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
export const jobLimit = 2048;
const resourceLimit = 256;
const maxTime = 4_000_000_000_000_000;
const ms = (v: unknown): v is number => integer(v, -maxTime, maxTime);
const duration = (v: unknown) => integer(v, 0, maxTime);
const skills = (v: unknown) => Array.isArray(v) && v.length <= 32 && v.every(s => typeof s === "string" && s.length > 0);
const span = (v: Record<string, unknown>) => ms(v.startMs) && ms(v.endMs) && v.startMs < v.endMs;
const interval = (v: unknown) => fields(v, ["startMs", "endMs"]) && span(v);
const point = (v: unknown) => fields(v, ["startMs", "endMs"]) && ms(v.startMs) && v.startMs === v.endMs;
const pin = (v: unknown) => fields(v, ["resourceId", "startMs", "endMs"]) && id(v.resourceId) &&
  (span(v) || ms(v.startMs) && v.startMs === v.endMs);

export function metadata(v: unknown): v is Omit<Snapshot, "jobs" | "resources"> {
  if (!fields(v, ["engine", "schema", "tx", "ctx"]) || v.engine !== ENGINE || v.schema !== 1 || !tx(v.tx)) return false;
  const ctx = v.ctx;
  return fields(ctx, ["seed", "clockMs", "timeZone", "tzVersion"]) && tx(ctx.seed) &&
    typeof ctx.clockMs === "string" && /^(?:0|-?[1-9]\d{0,18})$/.test(ctx.clockMs) &&
    BigInt.asIntN(64, BigInt(ctx.clockMs)).toString() === ctx.clockMs && typeof ctx.timeZone === "string" &&
    ctx.timeZone.length > 0 && typeof ctx.tzVersion === "string" && ctx.tzVersion.length > 0;
}

export function resource(v: unknown): v is Resource {
  return fields(v, ["availability", "capacity", "id", "label", "skills"], ["setupBufferMs", "costRateMinorPerHour"]) &&
    id(v.id) && typeof v.label === "string" && integer(v.capacity, 1, 1000) && skills(v.skills) &&
    Array.isArray(v.availability) && v.availability.every(interval) &&
    (v.setupBufferMs === undefined || duration(v.setupBufferMs)) &&
    (v.costRateMinorPerHour === undefined || integer(v.costRateMinorPerHour, 0));
}

export function job(v: unknown): v is Job {
  return fields(v, ["id", "label", "durationMs", "requiredSkills", "requiredCapacity", "priority", "predecessors"],
    ["dueMs", "earliestStartMs", "minSegmentMs", "pinned", "setupMs", "splitAllowed"]) &&
    id(v.id) && typeof v.label === "string" && duration(v.durationMs) &&
    integer(v.requiredCapacity, v.durationMs === 0 ? 0 : 1, 1000) &&
    skills(v.requiredSkills) && integer(v.priority) && Array.isArray(v.predecessors) &&
    v.predecessors.every(e => fields(e, ["jobId", "lagMs"]) && id(e.jobId) && ms(e.lagMs)) &&
    (v.dueMs === undefined || ms(v.dueMs)) && (v.earliestStartMs === undefined || ms(v.earliestStartMs)) &&
    (v.setupMs === undefined || duration(v.setupMs) && (v.durationMs !== 0 || v.setupMs === 0)) &&
    (v.splitAllowed === undefined || typeof v.splitAllowed === "boolean") &&
    (v.minSegmentMs === undefined || v.splitAllowed === true && integer(v.minSegmentMs, 1, maxTime)) &&
    (v.pinned === undefined || pin(v.pinned));
}

export function snapshot(v: unknown): v is Snapshot {
  if (!fields(v, ["ctx", "engine", "jobs", "resources", "schema", "tx"])) return false;
  const { jobs, resources, ...meta } = v;
  return metadata(meta) && Array.isArray(jobs) && jobs.length <= jobLimit && jobs.every(job) &&
    Array.isArray(resources) && resources.length <= resourceLimit && resources.every(resource);
}

function change(v: unknown) {
  if (!fields(v, ["element"]) || !fields(v.element, ["named"]) || !fields(v.element.named, ["key", "namespace"])) return false;
  const { namespace, key } = v.element.named;
  return id(key) && (namespace === "mayotray.schedule.job" || namespace === "mayotray.schedule.resource" ||
    namespace === "mayotray.schedule.plan" && key === "dispatch");
}

export function diff(v: unknown): v is MutationDiff {
  return fields(v, ["v", "baseTx", "tx", "changedInputs", "recomputedDependents"]) && v.v === 1 &&
    tx(v.baseTx) && tx(v.tx) && BigInt(v.tx) === BigInt(v.baseTx) + 1n &&
    Array.isArray(v.changedInputs) && v.changedInputs.every(change) &&
    Array.isArray(v.recomputedDependents) && v.recomputedDependents.every(change);
}

function assignment(v: unknown): v is Assignment {
  return fields(v, ["jobId", "resourceId", "segments", "setupStartMs", "latenessMs"], ["setupSkippedWindow"]) && id(v.jobId) &&
    id(v.resourceId) && ms(v.setupStartMs) && integer(v.latenessMs, 0) &&
    (v.setupSkippedWindow === undefined || interval(v.setupSkippedWindow)) &&
    Array.isArray(v.segments) && v.segments.length > 0 && (v.segments.every(interval) ||
      v.segments.length === 1 && point(v.segments[0]) && v.segments[0].startMs === v.setupStartMs);
}

function unscheduled(v: unknown): v is Unscheduled {
  return fields(v, ["jobId", "detail", "reason"]) && id(v.jobId) && typeof v.detail === "string" &&
    ["MissingSkill", "InsufficientCapacity", "MissedDeadline", "BlockedByPredecessor", "NoAvailabilityWindow", "RequiresSplit", "PinnedConflict"]
      .some(reason => reason === v.reason);
}

export function plan(v: unknown): v is SchedulePlan {
  return fields(v, ["assignments", "unscheduled", "resourceUtilizationBps", "makespanMs", "totalLatenessMs"]) &&
    integer(v.makespanMs, 0) && integer(v.totalLatenessMs, 0) && Array.isArray(v.assignments) &&
    v.assignments.every(assignment) && Array.isArray(v.unscheduled) && v.unscheduled.every(unscheduled) &&
    Array.isArray(v.resourceUtilizationBps) &&
    v.resourceUtilizationBps.every(r => fields(r, ["resourceId", "bps"]) && id(r.resourceId) && integer(r.bps, 0, 10000));
}

function blockedPin(v: unknown): v is BlockedPin {
  return fields(v, ["jobId", "pin", "reason"]) && id(v.jobId) && pin(v.pin) &&
    (v.reason === "outage" || v.reason === "predecessor" || v.reason === "releaseOrPredecessor");
}

export function cascade(v: unknown): v is Omit<Cascade, "blockedPins"> & { blockedPins?: BlockedPin[] } {
  return fields(v, ["movedJobs", "newlyScheduled", "newlyUnscheduled", "unaffectedCount"], ["blockedPins"]) &&
    Array.isArray(v.newlyScheduled) && v.newlyScheduled.every(assignment) &&
    Array.isArray(v.newlyUnscheduled) && v.newlyUnscheduled.every(unscheduled) &&
    (v.blockedPins === undefined || Array.isArray(v.blockedPins) && v.blockedPins.every(blockedPin)) &&
    integer(v.unaffectedCount, 0, jobLimit) && Array.isArray(v.movedJobs) && v.movedJobs.every(m =>
      fields(m, ["jobId", "beforeResource", "afterResource", "beforeStartMs", "afterStartMs",
        "beforeEndMs", "afterEndMs", "slipMs", "newlyLate"]) &&
      id(m.jobId) && id(m.beforeResource) && id(m.afterResource) && ms(m.beforeStartMs) && ms(m.afterStartMs) &&
      ms(m.beforeEndMs) && ms(m.afterEndMs) && m.slipMs === m.afterStartMs - m.beforeStartMs && typeof m.newlyLate === "boolean");
}
