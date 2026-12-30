import { EngineError } from "@mayotray/host";
import { ENGINE, ITEM_LIMIT, WINDOW_LIMIT } from "./types.js";
import type { Agent, DispatchPlan, Entry, Metrics, MutationDiff, Sla, SlaCalendar, SlaPolicy, Snapshot } from "./types.js";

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
const maxTime = 4_000_000_000_000_000;
const ms = (v: unknown) => integer(v, -maxTime, maxTime);
const count = (v: unknown) => integer(v, 0, ITEM_LIMIT);
const labels = (v: unknown) => Array.isArray(v) && v.length <= 32 && v.every(s => typeof s === "string" && s.length > 0);

export type Meta = Omit<Snapshot, "agents" | "calendars" | "items" | "policies">;
export function metadata(v: unknown): v is Meta {
  if (!fields(v, ["engine", "schema", "tx", "ctx"], ["cursor"]) || v.engine !== ENGINE || v.schema !== 1 ||
    !tx(v.tx) || v.cursor !== undefined && !id(v.cursor)) return false;
  const ctx = v.ctx;
  return fields(ctx, ["seed", "clockMs", "timeZone", "tzVersion"]) && tx(ctx.seed) &&
    typeof ctx.clockMs === "string" && /^(?:0|-?[1-9]\d{0,18})$/.test(ctx.clockMs) &&
    BigInt.asIntN(64, BigInt(ctx.clockMs)).toString() === ctx.clockMs && typeof ctx.timeZone === "string" &&
    ctx.timeZone.length > 0 && typeof ctx.tzVersion === "string" && ctx.tzVersion.length > 0;
}

export function agent(v: unknown): v is Agent {
  return fields(v, ["id", "skills", "maxConcurrent", "active"], ["weight"]) && id(v.id) && labels(v.skills) &&
    typeof v.active === "boolean" && integer(v.maxConcurrent, 1, 1_000_000) &&
    (v.weight === undefined || integer(v.weight, 1, 1_000_000));
}

export function calendar(v: unknown): v is SlaCalendar {
  return fields(v, ["id", "intervals"]) && id(v.id) && Array.isArray(v.intervals) && v.intervals.length <= WINDOW_LIMIT &&
    v.intervals.every((w, i, all) => fields(w, ["startMs", "endMs"]) && ms(w.startMs) && ms(w.endMs) &&
      w.startMs < w.endMs && (i === 0 || all[i - 1].endMs <= w.startMs));
}

export function policy(v: unknown): v is SlaPolicy {
  return fields(v, ["id", "calendarId", "firstResponseTargetMs", "resolutionTargetMs", "escalationThresholdsBps"]) &&
    id(v.id) && id(v.calendarId) && integer(v.firstResponseTargetMs, 1, maxTime) && integer(v.resolutionTargetMs, 1, maxTime) &&
    Array.isArray(v.escalationThresholdsBps) && v.escalationThresholdsBps.length <= 32 &&
    v.escalationThresholdsBps.every((n, i, all) => integer(n, 1, 10000) && (i === 0 || n > all[i - 1]));
}

function map(v: unknown) {
  return v !== null && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length <= 16 &&
    Object.entries(v).every(([k, s]) => id(k) && typeof s === "string");
}

export function entry(v: unknown): v is Entry {
  if (!fields(v, ["item", "status", "openedAtMs", "pauses"],
    ["agentId", "assignedAtMs", "firstResponseAtMs", "closedAtMs", "closedSla", "reassignedAtMs", "slaCarry", "slaStartedAtMs"]) ||
      !ms(v.openedAtMs) || !Array.isArray(v.pauses) || v.pauses.length > 64 ||
      !v.pauses.every(p => fields(p, ["startMs", "reason"], ["endMs"]) && ms(p.startMs) && typeof p.reason === "string" &&
        (p.endMs === undefined || ms(p.endMs) && p.endMs >= p.startMs))) return false;
  const item = v.item;
  return fields(item, ["id", "priority", "requiredSkills", "createdAtMs"], ["tags", "metadata", "slaPolicyId"]) &&
    id(item.id) && integer(item.priority) && ms(item.createdAtMs) && item.createdAtMs <= v.openedAtMs && labels(item.requiredSkills) &&
    (item.tags === undefined || labels(item.tags)) && (item.metadata === undefined || map(item.metadata)) &&
    (item.slaPolicyId === undefined || id(item.slaPolicyId)) && (v.agentId === undefined || id(v.agentId)) &&
    [v.assignedAtMs, v.firstResponseAtMs, v.closedAtMs, v.reassignedAtMs, v.slaStartedAtMs].every(t => t === undefined || ms(t)) &&
    (v.closedSla === undefined || v.status === "completed" && item.slaPolicyId !== undefined &&
      fields(v.closedSla, ["firstResponse", "resolution"]) && closedClock(v.closedSla.firstResponse) && closedClock(v.closedSla.resolution)) &&
    (v.slaCarry === undefined || v.status !== "completed" && item.slaPolicyId !== undefined && ms(v.slaStartedAtMs) &&
      fields(v.slaCarry, ["firstResponse", "resolution", "throughMs"]) && ms(v.slaCarry.throughMs) &&
      ms(v.firstResponseAtMs) && v.firstResponseAtMs <= v.slaCarry.throughMs && v.slaCarry.throughMs <= v.openedAtMs &&
      closedClock(v.slaCarry.firstResponse) && closedClock(v.slaCarry.resolution)) &&
    (v.assignedAtMs === undefined) === (v.agentId === undefined) &&
    (v.closedAtMs !== undefined) === (v.status === "completed" || v.status === "cancelled") &&
    ["queued", "assigned", "paused", "completed", "cancelled"].some(s => s === v.status);
}

export function snapshot(v: unknown): v is Snapshot {
  if (!fields(v, ["ctx", "engine", "schema", "tx", "agents", "calendars", "items", "policies"], ["cursor"])) return false;
  const { agents, calendars, items, policies, ...meta } = v;
  return metadata(meta) && Array.isArray(agents) && agents.length <= 128 && agents.every(agent) &&
    Array.isArray(calendars) && calendars.length <= 64 && calendars.every(calendar) &&
    Array.isArray(items) && items.length <= ITEM_LIMIT && items.every(entry) &&
    Array.isArray(policies) && policies.length <= 128 && policies.every(policy);
}

function change(v: unknown, derived: boolean) {
  if (!fields(v, ["element"]) || !fields(v.element, ["named"]) || !fields(v.element.named, ["key", "namespace"])) return false;
  const { namespace, key } = v.element.named;
  if (derived) return namespace === "mayotray.queue.report" && (key === "dispatch" || key === "metrics");
  if (namespace === "mayotray.queue.cursor") return key === "round_robin";
  return id(key) && ["agent", "calendar", "item", "policy"].some(s => `mayotray.queue.${s}` === namespace);
}

export function diff(v: unknown): v is MutationDiff {
  return fields(v, ["v", "baseTx", "tx", "changedInputs", "recomputedDependents"]) && v.v === 1 &&
    tx(v.baseTx) && tx(v.tx) && BigInt(v.tx) === BigInt(v.baseTx) + 1n &&
    Array.isArray(v.changedInputs) && v.changedInputs.every(c => change(c, false)) &&
    Array.isArray(v.recomputedDependents) && v.recomputedDependents.every(c => change(c, true));
}

export function plan(v: unknown): v is DispatchPlan {
  return fields(v, ["assignments", "unassigned", "cursor"]) && (v.cursor === null || id(v.cursor)) &&
    Array.isArray(v.assignments) && v.assignments.every(a => fields(a, ["itemId", "agentId"]) && id(a.itemId) && id(a.agentId)) &&
    Array.isArray(v.unassigned) && v.unassigned.every(a => fields(a, ["itemId", "reason"]) && id(a.itemId) &&
      ["NoMatchingSkill", "AllAgentsAtCapacity", "NoActiveAgents"].some(r => r === a.reason));
}

function closedClock(v: unknown) {
  return fields(v, ["elapsedActiveMs", "remainingActiveMs"], ["dueAtMs", "escalationBps"]) &&
    integer(v.elapsedActiveMs, 0, 2 * maxTime) && integer(v.remainingActiveMs, 0, maxTime) &&
    (v.dueAtMs === undefined || ms(v.dueAtMs)) && (v.escalationBps === undefined || integer(v.escalationBps, 1, 10000));
}

function clock(v: unknown) {
  return fields(v, ["elapsedActiveMs", "remainingActiveMs", "breached", "dueAtMs", "escalationBps", "horizonExhausted"]) &&
    integer(v.elapsedActiveMs, 0, 2 * maxTime) && integer(v.remainingActiveMs, 0, maxTime) && v.breached === (v.remainingActiveMs === 0) &&
    typeof v.horizonExhausted === "boolean" && (!v.horizonExhausted || v.dueAtMs === null && !v.breached) &&
    (v.dueAtMs === null || ms(v.dueAtMs)) && (v.escalationBps === null || integer(v.escalationBps, 1, 10000));
}

export function sla(v: unknown): v is Sla {
  return fields(v, ["firstResponse", "itemId", "resolution"]) && id(v.itemId) && clock(v.firstResponse) && clock(v.resolution);
}

function attainment(v: unknown) {
  return fields(v, ["atRisk", "attainmentBps", "breached", "met", "pending"]) &&
    [v.atRisk, v.breached, v.met, v.pending].every(count) && (v.attainmentBps === null || integer(v.attainmentBps, 0, 10000));
}

function distribution(v: unknown) {
  return fields(v, ["count", "p50", "p95"]) && count(v.count) && (v.count === 0
    ? v.p50 === null && v.p95 === null : integer(v.p50, 0) && integer(v.p95, v.p50));
}

export function metrics(v: unknown): v is Metrics {
  return fields(v, ["agents", "byPriority", "bySkill", "clocks", "depth", "firstResponse", "resolution", "resolutionMs", "waitMs"]) &&
    count(v.depth) && Array.isArray(v.clocks) && v.clocks.every(sla) &&
    Array.isArray(v.byPriority) && v.byPriority.every(r => fields(r, ["priority", "count"]) && integer(r.priority) && count(r.count)) &&
    Array.isArray(v.bySkill) && v.bySkill.every(r => fields(r, ["skill", "count"]) && typeof r.skill === "string" && count(r.count)) &&
    Array.isArray(v.agents) && v.agents.every(r => fields(r, ["agentId", "activeLoad", "utilizationBps"]) &&
      id(r.agentId) && count(r.activeLoad) && integer(r.utilizationBps, 0, 10000)) &&
    attainment(v.firstResponse) && attainment(v.resolution) && distribution(v.resolutionMs) && distribution(v.waitMs);
}
