import { event, fields, interval, localDateTime } from "./protocol.js";
import type { BusinessSchedule, Edit, Interval, LocalDateTime } from "./types.js";

const features = [
  "backToBack", "busy", "closed", "dstWeek", "earlyEdge", "lateEdge", "nearBuffer", "outsideHours", "tentative",
] as const;

export type ProposalFeature = typeof features[number];
export type ProposalHours = { startMinute: number; endMinute: number };
export type ProposalMultipliers = Partial<Record<ProposalFeature, number>>;
export type ProposalParticipant = {
  calendarId: string;
  zone?: string;
  optional?: boolean;
  hours?: ProposalHours;
  schedule?: BusinessSchedule;
  basePpm?: number;
  burdenPpm?: number;
  multipliers?: ProposalMultipliers;
};
export type ProposalRoom = { calendarId: string; capacity: number };
export type ProposeSlotsQuery = Interval & {
  durationMs: string;
  stepMs: string;
  meetingId: string;
  participants: ProposalParticipant[];
  title?: string;
  rooms?: ProposalRoom[];
  headcount?: number;
  maxResults?: number;
  distinct?: boolean;
  allowTentative?: boolean;
  scoreClosures?: boolean;
};
export type ProposalReason = { feature: ProposalFeature; factorPpm: number; detail: string };
export type ProposalPerson = {
  calendarId: string;
  zone: string;
  basePpm: number;
  optional: boolean;
  ppm: number;
  reasons: ProposalReason[];
};
export type RoomFit = ProposalRoom & { fit: "exact" | "fits" | "oversized" };
export type ProposedSlot = Interval & {
  allRequiredPpm: number;
  optionalExpectedPpm: number;
  burdenPpm: number;
  burden: string[];
  people: ProposalPerson[];
  room: RoomFit | null;
  edits: Extract<Edit, { op: "upsertEvent" }>[];
};
export type ProposeSlotsResult = { searched: number; feasible: number; proposals: ProposedSlot[] };
export type ProposalDeltaQuery = Interval & { calendarIds?: string[] };
export type ProposalConflict = Interval & {
  calendarId: string;
  eventId: string;
  recurrenceId: LocalDateTime;
  otherEventId: string;
  otherRecurrenceId: LocalDateTime;
  soft: boolean;
};
export type ProposalDelta = {
  newHard: number;
  newSoft: number;
  resolvedHard: number;
  resolvedSoft: number;
  added: ProposalConflict[];
  resolved: ProposalConflict[];
};

function count(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function reason(value: unknown): value is ProposalReason {
  return fields(value, "feature", "factorPpm", "detail") && features.some(name => name === value.feature) &&
    count(value.factorPpm, 10_000_000) && typeof value.detail === "string" && value.detail.length > 0;
}

function person(value: unknown): value is ProposalPerson {
  return fields(value, "calendarId", "zone", "basePpm", "optional", "ppm", "reasons") &&
    typeof value.calendarId === "string" && typeof value.zone === "string" && typeof value.optional === "boolean" &&
    count(value.basePpm, 1_000_000) && count(value.ppm, 1_000_000) &&
    Array.isArray(value.reasons) && value.reasons.every(reason);
}

function room(value: unknown): value is RoomFit {
  return fields(value, "calendarId", "capacity", "fit") && typeof value.calendarId === "string" &&
    count(value.capacity, 0x7fff_ffff) && value.capacity > 0 &&
    (value.fit === "exact" || value.fit === "fits" || value.fit === "oversized");
}

function proposedSlot(value: unknown): value is ProposedSlot {
  if (!fields(value, "startMs", "endMs", "allRequiredPpm", "optionalExpectedPpm", "burdenPpm", "burden",
    "people", "room", "edits") || !interval({ startMs: value.startMs, endMs: value.endMs }) ||
    !count(value.allRequiredPpm, 1_000_000) || !count(value.optionalExpectedPpm, 64_000_000) ||
    !count(value.burdenPpm, 64_000_000) || !Array.isArray(value.burden) ||
    !Array.isArray(value.people) || !value.people.every(person) || !value.people.some(p => !p.optional) ||
    (value.room !== null && !room(value.room)) || !Array.isArray(value.edits)) return false;
  const calendars = value.people.map(p => p.calendarId);
  if (!value.burden.every(id => calendars.includes(id))) return false;
  if (value.room) calendars.push(value.room.calendarId);
  return new Set(calendars).size === calendars.length && value.edits.length === calendars.length &&
    value.edits.every((edit, i) => fields(edit, "event", "op") && edit.op === "upsertEvent" &&
      event(edit.event) && edit.event.busy && edit.event.calendarId === calendars[i]);
}

export function proposeSlotsResult(value: unknown): value is ProposeSlotsResult {
  return fields(value, "searched", "feasible", "proposals") && count(value.searched, 10_000) &&
    count(value.feasible, value.searched) && Array.isArray(value.proposals) &&
    value.proposals.length <= Math.min(20, value.feasible) && value.proposals.every(proposedSlot);
}

function proposalConflict(value: unknown): value is ProposalConflict {
  return fields(value, "calendarId", "eventId", "recurrenceId", "otherEventId", "otherRecurrenceId",
    "startMs", "endMs", "soft") && interval({ startMs: value.startMs, endMs: value.endMs }) &&
    typeof value.calendarId === "string" && typeof value.eventId === "string" && typeof value.otherEventId === "string" &&
    localDateTime(value.recurrenceId) && localDateTime(value.otherRecurrenceId) && typeof value.soft === "boolean";
}

function pairs(value: unknown, hard: unknown, soft: unknown): boolean {
  return Array.isArray(value) && value.every(proposalConflict) && count(hard, value.length) &&
    soft === value.length - hard && value.filter(pair => !pair.soft).length === hard;
}

export function proposalDelta(value: unknown): value is ProposalDelta {
  return fields(value, "newHard", "newSoft", "resolvedHard", "resolvedSoft", "added", "resolved") &&
    pairs(value.added, value.newHard, value.newSoft) && pairs(value.resolved, value.resolvedHard, value.resolvedSoft);
}
