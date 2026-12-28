import { fields, localDateTime, milliseconds, stateAssertion } from "./protocol.js";
import type { Interval, LocalDateTime, Snapshot, StateAssertion } from "./types.js";

export type StateMatch = { calendar?: string; uid?: string; title?: string; category?: string };
export type StateRule = StateAssertion & { match: StateMatch };
export type StateSource = { calendar: string; state: Snapshot };
export type StateOccurrence = Interval & {
  calendar: string;
  calendarId: string;
  uid: string;
  recurrenceId: LocalDateTime | null;
  title: string;
  categories: string[];
  busy: boolean;
  tentative: boolean;
  state: StateAssertion | null;
};
export type ExternalOccurrence = Interval & Pick<StateOccurrence, "calendar" | "uid"> & Partial<StateOccurrence>;

type StateQuery = {
  defaults?: Record<string, string>;
  rules?: StateRule[];
  sources?: StateSource[];
  external?: ExternalOccurrence[];
};
export type ActiveAtQuery = StateQuery & { instantMs: string };
export type NextTransitionsQuery = StateQuery & { afterMs: string; untilMs?: string; n?: number };

export type StateContender = Pick<StateOccurrence, "calendar" | "uid" | "recurrenceId" | "startMs"> & {
  priority: number;
  rule: number | null;
  value: string;
};
export type StateDecision = {
  by: StateContender | null;
  decidedBy: "default" | "only" | "priority" | "start" | "order";
  contenders: StateContender[];
  value: string;
};
export type StateTransition = { atMs: string; kind: "end" | "start"; occurrence: number };
export type KeyChange = Pick<StateDecision, "by" | "decidedBy"> & { value: string | null; was: string | null };
export type StateChange = { atMs: string; changes: Record<string, KeyChange> };
export type ActiveAtResult = {
  instantMs: string;
  active: StateOccurrence[];
  count: number;
  state: Record<string, StateDecision>;
};
export type NextTransitionsResult = {
  afterMs: string;
  untilMs: string;
  active: number[];
  occurrences: StateOccurrence[];
  state: Record<string, StateDecision>;
  transitions: StateTransition[];
  stateChanges: StateChange[];
  count: number;
  complete: boolean;
  nextMs: string | null;
};

function index(value: unknown, length: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < length;
}

function dictionary<T>(value: unknown, guard: (entry: unknown) => entry is T): value is Record<string, T> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.entries(value).every(([key, entry]) => /^[ -~]{1,64}$/.test(key) && key.trim() === key && guard(entry));
}

function occurrence(value: unknown): value is StateOccurrence {
  return fields(value, "busy", "calendar", "calendarId", "categories", "endMs", "recurrenceId", "startMs", "state",
    "tentative", "title", "uid") && typeof value.calendar === "string" && typeof value.calendarId === "string" &&
    typeof value.uid === "string" && (value.recurrenceId === null || localDateTime(value.recurrenceId)) &&
    typeof value.title === "string" && Array.isArray(value.categories) && value.categories.every(c => typeof c === "string") &&
    typeof value.busy === "boolean" && typeof value.tentative === "boolean" &&
    (value.state === null || stateAssertion(value.state)) && milliseconds(value.startMs) && milliseconds(value.endMs) &&
    BigInt(value.startMs) < BigInt(value.endMs);
}

function contender(value: unknown): value is StateContender {
  return fields(value, "calendar", "priority", "recurrenceId", "rule", "startMs", "uid", "value") &&
    typeof value.calendar === "string" && typeof value.uid === "string" && typeof value.value === "string" &&
    (value.recurrenceId === null || localDateTime(value.recurrenceId)) && milliseconds(value.startMs) &&
    typeof value.priority === "number" && Number.isInteger(value.priority) &&
    value.priority >= -2147483648 && value.priority <= 2147483647 && (value.rule === null || index(value.rule, 64));
}

function winner({ by, decidedBy, value }: Record<"by" | "decidedBy" | "value", unknown>): boolean {
  if (decidedBy === "default") return by === null;
  return (decidedBy === "only" || decidedBy === "priority" || decidedBy === "start" || decidedBy === "order") &&
    contender(by) && by.value === value;
}

function decision(value: unknown): value is StateDecision {
  if (!fields(value, "by", "contenders", "decidedBy", "value") || typeof value.value !== "string" ||
    !winner(value) || !Array.isArray(value.contenders) || !value.contenders.every(contender)) return false;
  const [first, second] = value.contenders;
  if (!first) return value.decidedBy === "default";
  if (JSON.stringify(first) !== JSON.stringify(value.by)) return false;
  const reason = !second ? "only" : first.priority !== second.priority ? "priority" :
    first.startMs !== second.startMs ? "start" : "order";
  return reason === value.decidedBy;
}

function change(value: unknown): value is KeyChange {
  return fields(value, "by", "decidedBy", "value", "was") && winner(value) &&
    (value.was === null || typeof value.was === "string") &&
    (value.value === null || typeof value.value === "string") && value.was !== value.value;
}

export function activeAtResult(value: unknown): value is ActiveAtResult {
  if (!fields(value, "instantMs", "active", "count", "state") || !milliseconds(value.instantMs) ||
    !Array.isArray(value.active) || value.count !== value.active.length || !dictionary(value.state, decision)) return false;
  const at = BigInt(value.instantMs);
  return value.active.every(item => occurrence(item) && BigInt(item.startMs) <= at && at < BigInt(item.endMs));
}

export function nextTransitionsResult(value: unknown): value is NextTransitionsResult {
  if (!fields(value, "afterMs", "untilMs", "active", "occurrences", "state", "transitions", "stateChanges", "count",
    "complete", "nextMs") || !milliseconds(value.afterMs) || !milliseconds(value.untilMs) ||
    !Array.isArray(value.occurrences) || !value.occurrences.every(occurrence) || !Array.isArray(value.active) ||
    !dictionary(value.state, decision) || !Array.isArray(value.transitions) || value.count !== value.transitions.length ||
    !Array.isArray(value.stateChanges) || typeof value.complete !== "boolean") return false;
  const after = BigInt(value.afterMs);
  const until = BigInt(value.untilMs);
  const items = value.occurrences;
  if (after >= until || !value.active.every(i => index(i, items.length) &&
    BigInt(items[i]!.startMs) <= after && after < BigInt(items[i]!.endMs))) return false;
  let last = after;
  const instants = new Set<string>();
  for (const edge of value.transitions) {
    if (!fields(edge, "atMs", "kind", "occurrence") || !milliseconds(edge.atMs) ||
      (edge.kind !== "end" && edge.kind !== "start") || !index(edge.occurrence, items.length)) return false;
    const item = items[edge.occurrence]!;
    const at = BigInt(edge.atMs);
    if (at <= after || at > until || at < last || edge.atMs !== (edge.kind === "end" ? item.endMs : item.startMs)) return false;
    instants.add(edge.atMs);
    last = at;
  }
  if (value.complete ? value.nextMs !== null : last === after || value.nextMs !== String(last)) return false;
  last = after;
  for (const entry of value.stateChanges) {
    if (!fields(entry, "atMs", "changes") || !milliseconds(entry.atMs) || !instants.has(entry.atMs) ||
      BigInt(entry.atMs) <= last || !dictionary(entry.changes, change) || Object.keys(entry.changes).length === 0) return false;
    last = BigInt(entry.atMs);
  }
  return true;
}
