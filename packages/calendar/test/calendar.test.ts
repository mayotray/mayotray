import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EngineError, createWasmBrainPort, MemoryStorage } from "@mayotray/host";
import {
  CalendarError, calendarEvent, calendarWasmUrl, createCalendar, createDurableCalendar, localDateTime, tzifZone,
} from "@mayotray/calendar";
import type { Ctx, DurableKitOptions, Edit, Snapshot } from "@mayotray/calendar";
import { expect, it } from "vitest";

const wasmUrl = calendarWasmUrl;
assert(wasmUrl);
const bytes = readFileSync(wasmUrl);
const module = new WebAssembly.Module(bytes);
const calendar = createCalendar(module);
const ctx: Ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026f" };
const team: Edit = { op: "createCalendar", calendar: { id: "team", name: "Team" } };
const ms = (utc: string) => String(Date.parse(utc.length === 10 ? `${utc}T00:00:00Z` : utc));
const local = (year: number, month: number, day: number, hour = 0, minute = 0) =>
  localDateTime({ year, month, day }, hour, minute);
const window = (start: string, end: string) => ({ startMs: ms(start), endMs: ms(end) });
const genesis = () => calendar.init({ ctx }).state;
const apply = (state: Snapshot, ...edits: Edit[]) => calendar.apply({ state, baseTx: state.tx, ctx, edits });
const event = (id: string, start: ReturnType<typeof local>, rrule: string | null = null) =>
  calendarEvent({ id, calendarId: "team", start, durationMs: "3600000", rrule });

it("packages a zero-import guest with a stable URL, validated metadata, and a bytes loader", () => {
  expect(wasmUrl.href).toBe(import.meta.resolve("@mayotray/calendar/wasm/calendar.wasm"));
  expect(WebAssembly.Module.imports(module)).toEqual([]);
  expect(createCalendar(bytes).info()).toMatchObject({ abi: 1, kit: "mayotray.calendar", schema: 1 });
  expect(() => createCalendar(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0))).toThrow(EngineError);
  expect(() => calendar.expand({ ...window("2025-01-01", "2025-02-01"), state: genesis(), op: "info" } as never))
    .toThrow(CalendarError);
});

it("advertises every wire operation exposed by the calendar SDK", () => {
  const helpers = new Set(["info", "dryRunProposal", "toRows", "fromRows"]);
  const operations = Object.keys(calendar).filter(op => !helpers.has(op)).sort();
  expect(operations).toHaveLength(17);
  expect(calendar.info().capabilities).toEqual(operations);
});

it("distinguishes the last calendar day of a month from the 31st when it exists", () => {
  const start = local(2025, 1, 31, 9);
  const { state, diff } = apply(genesis(), team,
    { op: "upsertEvent", event: event("last", start, "FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=3") },
    { op: "upsertEvent", event: event("31st", start, "FREQ=MONTHLY;COUNT=3") });
  expect(diff.changedEvents.map(item => item.id)).toEqual(["31st", "last"]);
  expect(calendar.validate({ state })).toEqual({ tx: "1" });
  const occurrences = calendar.expand({ state, ...window("2025-01-01", "2025-06-01") });
  const instants = (id: string) => occurrences.filter(item => item.eventId === id).map(item => item.startMs);
  expect(instants("last")).toEqual(["2025-01-31T09:00:00Z", "2025-02-28T09:00:00Z", "2025-03-31T09:00:00Z"].map(ms));
  expect(instants("31st")).toEqual(["2025-01-31T09:00:00Z", "2025-03-31T09:00:00Z", "2025-05-31T09:00:00Z"].map(ms));
});

it("preserves recurrence IDs when moving occurrences, with exclusions and cancellations", () => {
  const jan1 = local(2025, 1, 1, 9);
  const jan2 = local(2025, 1, 2, 9);
  const jan3 = local(2025, 1, 3, 9);
  const jan4 = local(2025, 1, 4, 9);
  const { state } = apply(genesis(), team,
    { op: "upsertEvent", event: event("daily", jan1, "FREQ=DAILY;COUNT=4") },
    { op: "addException", eventId: "daily", recurrenceId: jan2 },
    { op: "overrideOccurrence", eventId: "daily", instance: { recurrenceId: jan3, replacement: null } },
    { op: "overrideOccurrence", eventId: "daily", instance: {
      recurrenceId: jan4, replacement: { start: local(2025, 1, 5, 12), durationMs: "1800000" },
    } });
  expect(calendar.expand({ state, ...window("2025-01-01", "2025-01-06") })).toMatchObject([
    { recurrenceId: jan1, startMs: ms("2025-01-01T09:00:00Z") },
    { recurrenceId: jan4, ...window("2025-01-05T12:00:00Z", "2025-01-05T12:30:00Z") },
  ]);
});

const tzif = {
  "America/Chicago": "545a69663200000000000000000000000000000000000000000000000000000000000000000000010000000100000000000000545a6966320000000000000000000000000000000000000000000000000000000000000400000002000000080000000065badf000000000065ed68800000000067271f70000000006774858000010000ffffaba00004ffffb9b0010043445400435354000a0a",
  "Europe/London": "545a69663200000000000000000000000000000000000000000000000000000000000000000000010000000100000000000000545a6966320000000000000000000000000000000000000000000000000000000000000400000002000000080000000065badf00000000006608b59000000000671d909000000000677485800001000000000000000400000e10010042535400474d54000a0a",
};

it("keeps 09:00 local across Chicago and London DST, and exposes fold/gap policy", () => {
  const chicago = "America/Chicago", london = "Europe/London";
  const zones: Edit[] = Object.entries(tzif).map(([id, hex]) =>
    ({ op: "registerZone", zone: tzifZone(id, Buffer.from(hex, "hex")) }));
  const { state } = apply(genesis(), team, ...zones,
    { op: "upsertEvent", event: { ...event("chicago", local(2024, 3, 9, 9), "FREQ=DAILY;COUNT=2"), zone: chicago } },
    { op: "upsertEvent", event: { ...event("london", local(2024, 3, 30, 9), "FREQ=DAILY;COUNT=2"), zone: london } });
  expect(calendar.expand({ state, ...window("2024-03-01", "2024-04-01") }).map(item => item.startMs)).toEqual([
    "2024-03-09T15:00:00Z", "2024-03-10T14:00:00Z", "2024-03-30T09:00:00Z", "2024-03-31T08:00:00Z",
  ].map(ms));
  const fold = { ...event("fold", local(2024, 11, 3, 1, 30)), zone: chicago };
  const gap = { ...event("gap", local(2024, 3, 10, 2, 30)), zone: chicago };
  expect(() => apply(state, { op: "upsertEvent", event: fold })).toThrowError(expect.objectContaining({
    code: "InvalidEdit", details: { editIndex: 0, reason: "AmbiguousLocalTime" },
  }));
  expect(() => apply(state, { op: "upsertEvent", event: { ...gap, policy: "first" } }))
    .toThrowError(expect.objectContaining({ code: "InvalidEdit", details: { editIndex: 0, reason: "NonexistentLocalTime" } }));
  for (const [policy, instant] of [["first", "06:30"], ["second", "07:30"]] as const) {
    const next = apply(state, { op: "upsertEvent", event: { ...fold, policy } }).state;
    expect(calendar.expand({ state: next, ...window("2024-11-03", "2024-11-04") })).toMatchObject([
      { eventId: "fold", startMs: ms(`2024-11-03T${instant}:00Z`) },
    ]);
  }
});

it("merges and clips busy intervals, leaves tentative events free, and respects half-open overlaps", () => {
  const { state } = apply(genesis(), team,
    { op: "upsertEvent", event: event("one", local(2025, 1, 1, 9)) },
    { op: "upsertEvent", event: event("two", local(2025, 1, 1, 10)) },
    { op: "upsertEvent", event: { ...event("tentative", local(2025, 1, 1, 11)), busy: false } });
  const range = window("2025-01-01T09:30:00Z", "2025-01-01T12:00:00Z");
  expect(calendar.freeBusy({ state, ...range, calendarIds: ["team"], minDurationMs: "3600000" })).toEqual({
    busy: [window("2025-01-01T09:30:00Z", "2025-01-01T11:00:00Z")],
    free: [window("2025-01-01T11:00:00Z", "2025-01-01T12:00:00Z")],
  });
  expect(calendar.findConflicts({ state, proposedEvent: event("one", local(2025, 1, 1, 9, 30)), windowEndMs: range.endMs }))
    .toEqual([{ eventId: "two", ...window("2025-01-01T10:00:00Z", "2025-01-01T10:30:00Z") }]);
  expect(calendar.findConflicts({ state, proposedEvent: event("new", local(2025, 1, 1, 11)), windowEndMs: range.endMs }))
    .toEqual([]);
});

it("skips weekend and declared holidays in either direction without counting the starting date", () => {
  const thursday = { year: 2025, month: 7, day: 3 };
  const monday = { year: 2025, month: 7, day: 7 };
  const holiday = { year: 2025, month: 7, day: 4 };
  const { state } = apply(genesis(), { op: "defineHolidaySet", holidaySet: { id: "company", dates: [holiday] } });
  const schedule = { holidaySets: ["company"], workweek: ["mo", "tu", "we", "th", "fr"] as const };
  const add = (startDate: typeof thursday, delta: number) =>
    calendar.addBusinessDays({ state, schedule: { ...schedule, workweek: [...schedule.workweek] }, startDate, delta });
  expect(add(thursday, 1)).toEqual(monday);
  expect(add(monday, -1)).toEqual(thursday);
  expect(add(holiday, 0)).toEqual(holiday);
});

it("rejects a stale base and an invalid second edit without changing the input snapshot", () => {
  const state = genesis();
  expect(() => calendar.apply({ state, baseTx: "1", ctx, edits: [team] }))
    .toThrowError(expect.objectContaining({ code: "Conflict", details: { headTx: "0" } }));
  expect(() => apply(state, team, team))
    .toThrowError(expect.objectContaining({ code: "InvalidEdit", details: { editIndex: 1, reason: "InvalidRequest" } }));
  expect(state.calendars).toEqual([]);
  expect(calendar.fork({ state: apply(state, team).state }).state).toMatchObject({ tx: "0", calendars: [team.calendar] });
});

it("round-trips sparse rows in byte order, independent of storage ordering", () => {
  const edits: Edit[] = ["\u{1f680}", "\ue000", "\\", "a"].map(id => ({ op: "createCalendar", calendar: { id, name: id } }));
  const { state } = apply(genesis(), team, ...edits);
  expect(state.calendars.map(item => item.id)).toEqual(["\\", "a", "team", "\ue000", "\u{1f680}"]);
  const rows = calendar.toRows(state);
  expect(rows).toHaveLength(6);
  expect(calendar.fromRows(rows.toReversed())).toEqual(state);
  expect(() => calendar.fromRows([...rows, rows[0]!])).toThrow(TypeError);
  expect(() => calendar.fromRows(rows.map(row => row.relation === "calendar" ? { ...row, key: "[]" } : row)))
    .toThrow(TypeError);
});

it("persists zone and event changes via real Brain, replays receipts, reopens, and reverts forward", async () => {
  const brainWasm = readFileSync(new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm")));
  const brain = createWasmBrainPort(new WebAssembly.Module(brainWasm));
  const options: DurableKitOptions = {
    brain, storage: new MemoryStorage(), doc: "team-calendar", actor: "scheduler",
    sampleContext: () => ctx, authorize: ({ actor }) => actor === "scheduler",
  };
  const first = createDurableCalendar(module, options);
  await first.create({ requestId: "create" });
  const command = { requestId: "publish", baseTx: "0", edits: [
    team, { op: "registerZone", zone: { id: "east", source: { mode: "fixed", offset: "+01:00" } } },
    { op: "upsertEvent", event: { ...event("kickoff", local(2025, 1, 1, 9)), zone: "east" } },
  ] satisfies Edit[] };
  const receipt = await first.apply(command);
  const reopened = createDurableCalendar(bytes, options);
  expect(await reopened.apply(command)).toBe(receipt);
  await expect(reopened.apply({ ...command, edits: [] })).rejects.toMatchObject({ code: "RequestMismatch" });
  const { revision, state } = await reopened.snapshot();
  expect(revision).toMatchObject({ tx: "1", engine: "mayotray.calendar/1", digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(state.zones.map(zone => zone.id)).toEqual(["east"]);
  expect((await reopened.changesSince({ tx: "0" })).changes[0]?.diff.changedInputs.map(item => item.kind))
    .toEqual(["calendar", "event", "zone"]);
  const range = window("2025-01-01", "2025-01-02");
  expect(await reopened.expand(range)).toMatchObject([{ eventId: "kickoff", startMs: ms("2025-01-01T08:00:00Z") }]);
  await reopened.fork({ requestId: "fork", at: "1", target: "preview" });
  const preview = createDurableCalendar(module, { ...options, doc: "preview" });
  expect(await preview.head()).toMatchObject({ tx: "0" });
  expect(await preview.expand(range)).toEqual(await reopened.expand(range));
  await reopened.undo({ requestId: "undo", baseTx: "1" });
  expect(await reopened.head()).toMatchObject({ tx: "2" });
  expect(await reopened.expand(range)).toEqual([]);
  expect(await reopened.expand({ ...range, at: "1" })).toMatchObject([{ eventId: "kickoff" }]);
  expect((await reopened.changesSince({ tx: "1" })).changes[0]?.diff.changedInputs.at(-1))
    .toMatchObject({ kind: "zone", id: "east", after: null });
  const denied = createDurableCalendar(module, { ...options, actor: "guest" });
  await expect(denied.expand(range)).rejects.toMatchObject({ code: "Forbidden" });
});
