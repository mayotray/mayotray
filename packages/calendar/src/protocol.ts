import type {
  Availability, Calendar, CalendarEvent, Change, CivilDate, EventConflict, HolidaySet,
  IcsImportLoss, InstanceTrace, Interval, LocalDateTime, MutationDiff, Occurrence, Snapshot, SolarTime, StateAssertion, Zone,
} from "./types.js";
import type { Ctx } from "@mayotray/host";

export function fields<T extends string>(value: unknown, ...keys: T[]): value is Record<T, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
const string = (value: unknown): value is string => typeof value === "string";
const list = <T>(value: unknown, item: (entry: unknown) => entry is T): value is T[] =>
  Array.isArray(value) && value.every(item);

export function tx(value: unknown): value is string {
  return string(value) && value.length > 0 && value.length <= 20 && !/[^0-9]/.test(value) &&
    (value === "0" || value[0] !== "0") && BigInt(value) <= 0xffff_ffff_ffff_ffffn;
}

export function milliseconds(value: unknown): value is string {
  if (!string(value) || !/^(0|-?[1-9][0-9]{0,18})$/.test(value)) return false;
  const number = BigInt(value);
  return BigInt.asIntN(64, number) === number && String(number) === value;
}

export function context(value: unknown): value is Ctx {
  return fields(value, "clockMs", "seed", "timeZone", "tzVersion") && milliseconds(value.clockMs) &&
    tx(value.seed) && BigInt(value.seed) < (1n << 63n) && string(value.timeZone) && string(value.tzVersion);
}

export function civilDate(value: unknown): value is CivilDate {
  return fields(value, "year", "month", "day") && integer(value.year) && integer(value.month) && integer(value.day);
}

export function localDateTime(value: unknown): value is LocalDateTime {
  return fields(value, "date", "hour", "minute", "second", "millisecond") && civilDate(value.date) &&
    integer(value.hour) && integer(value.minute) && integer(value.second) && integer(value.millisecond);
}

function optionalFields<T extends string, U extends string>(
  value: unknown, required: T[], optional: U[],
): value is Record<T, unknown> & Partial<Record<U, unknown>> {
  return fields<T | U>(value, ...required, ...optional.filter(key => value != null && Object.hasOwn(value, key)));
}

export function stateAssertion(value: unknown): value is StateAssertion {
  return optionalFields(value, ["set"], ["priority"]) && (value.priority === undefined || integer(value.priority)) &&
    value.set !== null && typeof value.set === "object" && !Array.isArray(value.set) &&
    Object.values(value.set).every(string);
}

function solarEvent(value: unknown): boolean {
  return string(value) && ["sunrise", "sunset", "solarNoon", "civilDawn", "civilDusk", "nauticalDawn",
    "nauticalDusk", "astronomicalDawn", "astronomicalDusk"].includes(value);
}

function solar(value: unknown): boolean {
  return optionalFields(value, ["at", "lat", "lon"], ["durationMinutes", "offsetMinutes"]) &&
    solarEvent(value.at) && string(value.lat) && string(value.lon) &&
    (value.offsetMinutes === undefined || integer(value.offsetMinutes)) &&
    (value.durationMinutes === undefined || integer(value.durationMinutes));
}

export function solarTime(value: unknown): value is SolarTime {
  return fields(value, "at", "date", "instantMs", "local", "none") && solarEvent(value.at) && civilDate(value.date) &&
    (value.none === null ? milliseconds(value.instantMs) && localDateTime(value.local)
      : (value.none === "alwaysAbove" || value.none === "alwaysBelow") && value.instantMs === null && value.local === null);
}

export function instanceTrace(value: unknown): value is InstanceTrace {
  return fields(value, "exists", "startMs", "endMs", "reason", "solar") && string(value.reason) &&
    (value.solar === null || solarTime(value.solar)) &&
    (value.exists === true ? timeRange(value) && ["scheduled", "shifted", "override", "solar"].includes(value.reason)
      : value.exists === false && value.startMs === null && value.endMs === null &&
        ["notInSeries", "nonexistentLocalTime", "noSolarEvent", "excluded", "cancelled"].includes(value.reason));
}

function override(value: unknown): boolean {
  return optionalFields(value, ["recurrenceId", "replacement"], ["state"]) &&
    (value.state === undefined || stateAssertion(value.state)) && localDateTime(value.recurrenceId) &&
    (value.replacement === null || (fields(value.replacement, "start", "durationMs") &&
      localDateTime(value.replacement.start) && milliseconds(value.replacement.durationMs)));
}

export function calendar(value: unknown): value is Calendar {
  return fields(value, "id", "name") && string(value.id) && string(value.name);
}

export function event(value: unknown): value is CalendarEvent {
  return optionalFields(value, ["id", "calendarId", "start", "zone", "durationMs", "busy", "policy", "rrule",
    "rdates", "exdates", "overrides"], ["title", "categories", "tentative", "state", "solar", "gap",
    "allDay", "cancelled", "description", "location"]) &&
    (value.allDay === undefined || typeof value.allDay === "boolean") &&
    (value.cancelled === undefined || typeof value.cancelled === "boolean") &&
    (value.description === undefined || string(value.description)) &&
    (value.location === undefined || string(value.location)) &&
    (value.title === undefined || string(value.title)) && (value.categories === undefined || list(value.categories, string)) &&
    (value.tentative === undefined || typeof value.tentative === "boolean") &&
    (value.state === undefined || stateAssertion(value.state)) && (value.solar === undefined || solar(value.solar)) &&
    (value.gap === undefined || value.gap === "skip" || value.gap === "shift") &&
    string(value.id) && string(value.calendarId) && localDateTime(value.start) &&
    string(value.zone) && milliseconds(value.durationMs) && typeof value.busy === "boolean" &&
    (value.policy === "first" || value.policy === "second" || value.policy === "reject") &&
    (value.rrule === null || string(value.rrule)) && list(value.rdates, localDateTime) &&
    list(value.exdates, localDateTime) && Array.isArray(value.overrides) && value.overrides.every(override);
}

const importCodes: Record<IcsImportLoss["code"], true> = {
  InvalidComponent: true, InvalidDate: true, InvalidDuration: true, InvalidEvent: true, InvalidLine: true,
  InvalidOverride: true, InvalidRule: true, InvalidText: true, InvalidZone: true, DuplicateUid: true,
  FloatingTime: true, OverrideMetadata: true, UnsupportedComponent: true, UnsupportedParameter: true,
  UnsupportedProperty: true, Utf8Bom: true, ZoneMismatch: true,
};
export function icsImportLoss(value: unknown): value is IcsImportLoss {
  return fields(value, "code", "detail", "location") && string(value.code) && Object.hasOwn(importCodes, value.code) &&
    string(value.detail) && value.detail.length > 0 && string(value.location) && /^\/lines\/[1-9][0-9]*$/.test(value.location);
}

export function holidaySet(value: unknown): value is HolidaySet {
  return fields(value, "id", "dates") && string(value.id) && list(value.dates, civilDate);
}

export function zone(value: unknown): value is Zone {
  return fields(value, "id", "source") && string(value.id) &&
    ((fields(value.source, "mode", "offset") && value.source.mode === "fixed" && string(value.source.offset)) ||
      (fields(value.source, "mode", "bytes") && value.source.mode === "tzif" && string(value.source.bytes)));
}

export function snapshot(value: unknown): value is Snapshot {
  return fields(value, "tx", "engine", "schema", "ctx", "calendars", "events", "holidaySets", "zones") &&
    value.engine === "mayotray.calendar/1" && value.schema === 1 && tx(value.tx) && context(value.ctx) &&
    list(value.calendars, calendar) && list(value.events, event) && list(value.holidaySets, holidaySet) && list(value.zones, zone);
}

function changes<T extends { id: string }>(value: unknown, guard: (entry: unknown) => entry is T): value is Change<T>[] {
  return Array.isArray(value) && value.every(item => fields(item, "id", "before", "after") && string(item.id) &&
    (item.before === null || (guard(item.before) && item.before.id === item.id)) &&
    (item.after === null || (guard(item.after) && item.after.id === item.id)) &&
    (item.before !== null || item.after !== null));
}

export function mutationDiff(value: unknown): value is MutationDiff {
  return fields(value, "baseTx", "tx", "v", "changedCalendars", "changedEvents", "changedHolidaySets") &&
    value.v === 1 && tx(value.baseTx) && tx(value.tx) &&
    changes(value.changedCalendars, calendar) && changes(value.changedEvents, event) &&
    changes(value.changedHolidaySets, holidaySet);
}

function timeRange(value: Record<"startMs" | "endMs", unknown>): boolean {
  return milliseconds(value.startMs) && milliseconds(value.endMs) && BigInt(value.startMs) < BigInt(value.endMs);
}

export function interval(value: unknown): value is Interval {
  return fields(value, "startMs", "endMs") && timeRange(value);
}

function occurrence(value: unknown): value is Occurrence {
  return fields(value, "startMs", "endMs", "busy", "calendarId", "eventId", "recurrenceId") && timeRange(value) &&
    typeof value.busy === "boolean" && string(value.calendarId) && string(value.eventId) && localDateTime(value.recurrenceId);
}

export function occurrences(value: unknown): value is Occurrence[] {
  return list(value, occurrence);
}

export function availability(value: unknown): value is Availability {
  return fields(value, "busy", "free") && list(value.busy, interval) && list(value.free, interval);
}

function conflict(value: unknown): value is EventConflict {
  return fields(value, "startMs", "endMs", "eventId") && timeRange(value) && string(value.eventId);
}

export function conflicts(value: unknown): value is EventConflict[] {
  return list(value, conflict);
}
