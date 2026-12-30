import type { Tx } from "@mayotray/host";
import type { Blueprint, Instance, MutationDiff, SlaCheck, Snapshot } from "./types.js";

export const engineId = "mayotray.workflow/1";

export function fields(value: unknown, required: readonly string[], optional: readonly string[] = []):
  value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

const integer = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);
const millis = (v: unknown) => integer(v) && v >= 0;
const text = (v: unknown): v is string => typeof v === "string" && v.length > 0;
export const id = (v: unknown): v is string => text(v) && v.length <= 96 && !/[^a-zA-Z0-9_.-]/.test(v);
export const tx = (v: unknown): v is Tx => text(v) && /^(0|[1-9][0-9]{0,19})$/.test(v) && BigInt(v) <= 0xffff_ffff_ffff_ffffn;
const oneOf = (v: unknown, ...allowed: string[]) => typeof v === "string" && allowed.includes(v);
const list = (v: unknown, test: (item: unknown) => boolean) => Array.isArray(v) && v.every(test);

function sla(v: unknown) {
  if (!fields(v, ["durationMs", "escalationTargets"], ["window", "warningMs"]) ||
      !integer(v.durationMs) || v.durationMs <= 0 || !list(v.escalationTargets, id) ||
      (v.warningMs !== undefined && !millis(v.warningMs))) return false;
  const w = v.window;
  return w === undefined || (fields(w, ["weekdays", "startMinute", "endMinute"]) &&
    list(w.weekdays, d => oneOf(d, "mo", "tu", "we", "th", "fr", "sa", "su")) &&
    integer(w.startMinute) && integer(w.endMinute) && w.startMinute >= 0 && w.startMinute < w.endMinute && w.endMinute <= 1440);
}

function value(v: unknown) {
  return fields(v, ["kind", "value"]) && (v.kind === "integer" ? integer(v.value) :
    v.kind === "string" ? typeof v.value === "string" : v.kind === "boolean" && typeof v.value === "boolean");
}

function quorum(v: unknown, defaults: boolean) {
  if (defaults && fields(v, ["k"], ["actors", "roles", "distinctFromRequester"])) {
    v = { actors: [], roles: [], distinctFromRequester: false, ...v };
  }
  return fields(v, ["actors", "roles", "k", "distinctFromRequester"]) &&
    list(v.actors, id) && list(v.roles, id) && integer(v.k) && v.k > 0 && typeof v.distinctFromRequester === "boolean";
}

function edge(v: unknown, defaults: boolean) {
  return fields(v, ["from", "id", "to"], ["required", "guards", "quorum"]) && id(v.from) && id(v.id) && id(v.to) &&
    (v.required === undefined || list(v.required, id)) && (v.quorum === undefined || quorum(v.quorum, defaults)) &&
    (v.guards === undefined || list(v.guards, g => fields(g, ["field", "op", "value"]) && id(g.field) &&
      value(g.value) && (g.op === "eq" || (oneOf(g.op, "lt", "lte", "gt", "gte") &&
        fields(g.value, ["kind", "value"]) && g.value.kind === "integer"))));
}

export function blueprint(v: unknown, defaults = false): v is Blueprint {
  return fields(v, ["id", "states", "transitions"]) && id(v.id) && list(v.transitions, t => edge(t, defaults)) &&
    list(v.states, s => fields(s, ["id", "kind"], ["sla"]) && id(s.id) &&
      (oneOf(s.kind, "initial", "intermediate") ? s.sla === undefined || sla(s.sla) :
        oneOf(s.kind, "terminal", "cancelled") && s.sla === undefined));
}

function event(v: unknown) {
  return fields(v, ["actor", "approvals", "atUtc", "cause", "fields", "key", "staged", "transition"]) &&
    id(v.actor) && millis(v.atUtc) && text(v.cause) && id(v.key) && typeof v.staged === "boolean" && id(v.transition) &&
    list(v.approvals, a => fields(a, ["actor", "atUtc"], ["role"]) &&
      id(a.actor) && millis(a.atUtc) && (a.role === undefined || id(a.role))) &&
    list(v.fields, f => fields(f, ["name", "value"]) && id(f.name) && value(f.value));
}

export function instance(v: unknown): v is Instance {
  return fields(v, ["enteredUtc", "id", "log", "requester", "startedUtc", "state", "status"]) &&
    millis(v.enteredUtc) && id(v.id) && list(v.log, event) && id(v.requester) && millis(v.startedUtc) &&
    id(v.state) && oneOf(v.status, "not_required", "pending", "approved");
}

export type Metadata = Omit<Snapshot, "blueprint" | "instances">;
export function metadata(v: unknown): v is Metadata {
  if (!fields(v, ["ctx", "engine", "schema", "tx"]) || v.engine !== engineId || v.schema !== 1 || !tx(v.tx)) return false;
  const c = v.ctx;
  return fields(c, ["clockMs", "seed", "timeZone", "tzVersion"]) && text(c.clockMs) &&
    /^(0|-?[1-9][0-9]{0,18})$/.test(c.clockMs) && BigInt.asIntN(64, BigInt(c.clockMs)) === BigInt(c.clockMs) &&
    tx(c.seed) && text(c.timeZone) && text(c.tzVersion);
}

export function snapshot(v: unknown): v is Snapshot {
  if (!fields(v, ["ctx", "engine", "schema", "tx", "blueprint", "instances"])) return false;
  const { blueprint: definition, instances, ...meta } = v;
  return metadata(meta) && blueprint(definition) && list(instances, instance);
}

function change(v: unknown, input: boolean) {
  if (!fields(v, ["element"]) || !fields(v.element, ["named"]) ||
      !fields(v.element.named, ["key", "namespace"]) || !id(v.element.named.key)) return false;
  const { namespace } = v.element.named;
  return input ? namespace === "mayotray.workflow.log" :
    oneOf(namespace, "mayotray.workflow.state", "mayotray.workflow.approval");
}

export function diff(v: unknown, baseTx: Tx, next: Tx): v is MutationDiff {
  return fields(v, ["v", "baseTx", "tx", "changedInputs", "recomputedDependents"]) &&
    v.v === 1 && v.baseTx === baseTx && v.tx === next &&
    list(v.changedInputs, item => change(item, true)) && list(v.recomputedDependents, item => change(item, false));
}

export function slaChecks(v: unknown): v is SlaCheck[] {
  return list(v, c => fields(c, ["id", "state", "status", "deadlineUtc", "elapsedMs", "escalationTargets"]) &&
    id(c.id) && id(c.state) && oneOf(c.status, "on_track", "warning", "breached") && millis(c.deadlineUtc) &&
    millis(c.elapsedMs) && list(c.escalationTargets, id));
}
