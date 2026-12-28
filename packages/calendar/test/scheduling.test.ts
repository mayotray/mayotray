import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createWasmBrainPort, MemoryStorage } from "@mayotray/host";
import {
  CalendarError, calendarEvent, calendarWasmUrl, createCalendar, createDurableCalendar, localDateTime,
} from "@mayotray/calendar";
import type { CalendarEventInput, Edit, ProposeSlotsQuery } from "@mayotray/calendar";
import { expect, it } from "vitest";
import { exportIcs, IcsRefusal } from "../src/ics.js";

assert(calendarWasmUrl);
const module = new WebAssembly.Module(readFileSync(calendarWasmUrl));
const kit = createCalendar(module);
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026f" };
const chicago = "America/Chicago", london = "Europe/London";
const zoneEdits: Edit[] = Object.entries({
  [chicago]: "545a69663200000000000000000000000000000000000000000000000000000000000000000000010000000100000000000000545a696632000000000000000000000000000000000000000000000000000000000000040000000200000008000000006b36ec80000000006b964900000000006ccffff0000000006d18200000010000ffffaba00004ffffb9b0010043445400435354000a0a",
  [london]: "545a69663200000000000000000000000000000000000000000000000000000000000000000000010000000100000000000000545a696632000000000000000000000000000000000000000000000000000000000000040000000200000008000000006b36ec80000000006ba85b90000000006cc67110000000006d1820000001000000000000000400000e10010042535400474d54000a0a",
}).map(([id, bytes]) => ({ op: "registerZone", zone: { id, source: { mode: "tzif", bytes } } }));
const local = (day: number, hour = 0, minute = 0, month = 3) =>
  localDateTime({ year: 2027, month, day }, hour, minute);
const ms = (day: number, hour = 0, minute = 0, second = 0) => String(Date.UTC(2027, 2, day, hour, minute, second));
const create = (id: string): Edit => ({ op: "createCalendar", calendar: { id, name: id } });
const put = (input: CalendarEventInput): Edit => ({ op: "upsertEvent", event: calendarEvent(input) });
const setup = (...edits: Edit[]) => kit.apply({ state: kit.init({ ctx }).state, baseTx: "0", ctx, edits }).state;

it("resolves a transparent family Vacation against weekend heat and external weather facts", () => {
  const state = setup(...zoneEdits, create("home"), put({
    calendarId: "home", id: "heat", start: local(13, 8), zone: chicago, durationMs: "52200000",
    rrule: "FREQ=WEEKLY;BYDAY=SA,SU", state: { set: { thermostat: "heat:21" } },
  }));
  const family = setup(...zoneEdits, create("people"), put({
    calendarId: "people", id: "break", title: "Vacation", categories: ["Travel"], start: local(13),
    zone: chicago, busy: false, durationMs: "169200000",
  }));
  const policy = {
    state, sources: [{ calendar: "family", state: family }],
    rules: [{ match: { calendar: "family", title: " vacation ", category: "travel" },
      priority: 100, set: { thermostat: "eco:15", sprinkler: "off" } }],
    defaults: { thermostat: "setback:17", sprinkler: "on" },
  };
  const instantMs = ms(13, 14, 30);
  expect(kit.activeAt({ state, instantMs }).state.thermostat?.value).toBe("heat:21");
  const active = kit.activeAt({ ...policy, instantMs });
  expect(active.state.thermostat).toMatchObject({
    value: "eco:15", decidedBy: "priority", by: { calendar: "family", uid: "break", rule: 0 },
    contenders: [{ priority: 100 }, { calendar: "self", uid: "heat", priority: 0 }],
  });
  expect(kit.activeAt({ ...policy, instantMs: ms(14, 13, 30) }).state.thermostat).toEqual(expect.objectContaining({
    value: "eco:15", decidedBy: "priority",
  }));
  expect(kit.freeBusy({ state: family, calendarIds: ["people"], startMs: ms(13), endMs: ms(16), minDurationMs: "0" }).busy)
    .toEqual([]);
  const page = kit.nextTransitions({ ...policy, afterMs: ms(13), untilMs: ms(15, 5) });
  expect(page.count).toBe(6);
  expect(page.stateChanges.map(c => [c.atMs, c.changes.thermostat?.value])).toEqual([
    [ms(13, 6), "eco:15"], [ms(15, 5), "setback:17"],
  ]);
  const rain = { calendar: "weather", uid: "rain", startMs: ms(15), endMs: ms(16),
    state: { set: { sprinkler: "off" }, priority: 200 } };
  expect(kit.activeAt({ ...policy, instantMs: ms(15, 5), external: [rain] }).state.sprinkler?.by?.calendar).toBe("weather");
  expect(kit.activeAt({ ...policy, instantMs: ms(15, 5) }).state.sprinkler?.value).toBe("on");
});

it("pages end/start ties without an intermediate default and round-trips state on an override", () => {
  const state = setup(create("a"), put({
    calendarId: "a", id: "run", start: local(13), durationMs: "86400000", rrule: "FREQ=DAILY;COUNT=2",
    state: { set: { fan: "slow" } },
  }), { op: "overrideOccurrence", eventId: "run", instance: {
    recurrenceId: local(14), replacement: { start: local(14), durationMs: "3600000" }, state: { set: { fan: "fast" } },
  } });
  expect(kit.fromRows(kit.toRows(state))).toEqual(state);
  const page = kit.nextTransitions({ state, afterMs: ms(13), n: 1 });
  expect(page.transitions.map(t => t.kind)).toEqual(["end", "start"]);
  expect(page.stateChanges).toMatchObject([{ changes: { fan: { was: "slow", value: "fast" } } }]);
  expect(page.nextMs).toBe(ms(14));
  const rest = kit.nextTransitions({ state, afterMs: page.nextMs!, n: 1 });
  expect(rest.complete).toBe(true);
  expect(rest.stateChanges).toMatchObject([{ atMs: ms(14, 1), changes: { fan: { was: "fast", value: null } } }]);
});

it("skips a meeting, shifts a boiler, and schedules from actual completion rather than an RRULE", () => {
  const daily = { calendarId: "a", start: local(13, 2, 30), zone: chicago, durationMs: "1800000",
    rrule: "FREQ=DAILY;COUNT=2" };
  const state = setup(...zoneEdits, create("a"), put({ ...daily, id: "meeting" }),
    put({ ...daily, id: "boiler", gap: "shift" }));
  const recurrenceId = local(14, 2, 30);
  expect(kit.trace({ state, eventId: "meeting", recurrenceId }).reason).toBe("nonexistentLocalTime");
  expect(kit.trace({ state, eventId: "meeting", recurrenceId: local(14, 2, 45) }).reason).toBe("notInSeries");
  expect(kit.trace({ state, eventId: "boiler", recurrenceId })).toMatchObject({ reason: "shifted", startMs: ms(14, 8, 30) });
  expect(kit.expand({ state, startMs: ms(14), endMs: ms(16) })).toMatchObject([
    { eventId: "boiler", recurrenceId, startMs: ms(14, 8, 30) },
    { eventId: "meeting", startMs: ms(15, 7, 30) },
  ]);
  const completed = { state, zone: chicago, days: 3, completedMs: ms(11, 8, 30) };
  expect(kit.scheduleNextAfterCompletion(completed)).toBe(ms(14, 8, 30));
  expect(kit.scheduleNextAfterCompletion({ ...completed, completedMs: ms(12, 8, 30) })).toBe(ms(15, 7, 30));
  expect(() => kit.scheduleNextAfterCompletion({ ...completed, gap: "skip" })).toThrow(CalendarError);
});

it("keeps nominal solar dates through DST, exports the rule or materializes exact UTC times", () => {
  const solar = { at: "sunset", offsetMinutes: -30, lat: 41.8781, lon: -87.6298, durationMinutes: 5 } as const;
  const state = setup(...zoneEdits, create("a"), put({
    id: "porch", calendarId: "a", start: local(13, 2, 30), zone: chicago, rrule: "FREQ=DAILY;COUNT=3",
    durationMs: "60000", busy: false, solar, state: { set: { porch: "on" } }, exdates: [local(15, 2, 30)],
  }));
  const window = { startMs: ms(13), endMs: ms(16) };
  expect(kit.expand({ state, ...window })).toMatchObject([
    { startMs: ms(13, 23, 24, 39), endMs: ms(13, 23, 29, 39) },
    { startMs: ms(14, 23, 25, 47), endMs: ms(14, 23, 30, 47), recurrenceId: local(14, 2, 30) },
  ]);
  expect(kit.activeAt({ state, instantMs: ms(14, 23, 26) }).state.porch?.value).toBe("on");
  const raw = kit.exportIcs({ state }).replaceAll("\r\n ", "");
  expect(raw).toContain("X-MAYOTRAY-STATE;VALUE=TEXT:");
  expect(raw).toContain("X-MAYOTRAY-SOLAR;VALUE=TEXT:");
  expect(raw).toContain("RRULE:FREQ=DAILY;COUNT=3");
  const materialized = kit.exportIcs({ state, window });
  expect(materialized.match(/BEGIN:VEVENT/g)).toHaveLength(2);
  expect(materialized).toContain("UID:porch#20270314T023000\r\n");
  expect(materialized).toContain("DTSTART:20270314T232547Z\r\nDTEND:20270314T233047Z");
  expect(materialized).not.toMatch(/RRULE|X-MAYOTRAY-SOLAR/);

  expect(() => exportIcs(kit, { state })).toThrow(new IcsRefusal("LossyExport"));
  const ruleArtifact = exportIcs(kit, { state, partial: true });
  expect(new TextDecoder().decode(ruleArtifact.bytes)).toBe(kit.exportIcs({ state }));
  expect(ruleArtifact.losses).toEqual([
    { code: "NamedZoneRequiresRegistry", location: "/zones/0", detail: expect.any(String) },
  ]);
  expect(() => exportIcs(kit, { state, window })).toThrow(new IcsRefusal("LossyExport"));
  const artifact = exportIcs(kit, { state, window, partial: true });
  expect(new TextDecoder().decode(artifact.bytes)).toBe(materialized);
  expect(artifact.losses.map(({ code, location }) => [code, location])).toEqual([
    ["RecurrenceMaterialized", "/events/0"], ["SolarMaterialized", "/events/0"], ["LocalTimeMaterialized", "/events/0"],
  ]);
});

it("distinguishes absent Tromsø sun from winter twilight and handles a sunset past midnight", () => {
  const place = { lat: 69.6492, lon: 18.9553, zone: "+01:00" };
  const start = local(21, 9, 0, 12);
  const state = setup(create("a"), put({
    id: "lamp", calendarId: "a", start, zone: place.zone, durationMs: "60000",
    solar: { at: "sunrise", lat: place.lat, lon: place.lon },
  }));
  expect(kit.trace({ state, eventId: "lamp", recurrenceId: start })).toMatchObject({
    exists: false, reason: "noSolarEvent", solar: { none: "alwaysBelow" },
  });
  const winter = kit.solarTimes({ ...place, state, date: start.date });
  expect(winter).toHaveLength(9);
  expect(winter.find(t => t.at === "civilDawn")?.instantMs).toBe("1829377863000");
  expect(winter.find(t => t.at === "civilDusk")?.instantMs).toBe("1829393588000");
  expect(kit.solarTimes({ ...place, state, zone: "+02:00", date: local(17, 0, 0, 5).date, days: 2, events: ["sunset"] }))
    .toMatchObject([{ instantMs: "1810592373000", local: { date: { day: 18 } } }, { none: "alwaysAbove" }]);
  expect(() => kit.solarTimes({ ...place, state, date: start.date, lat: 91 })).toThrow(CalendarError);
});

const team = ["alex", "sam", "priya", "booth", "hudson", "lake"];
const meetings: Edit[] = [...zoneEdits, ...team.map(create),
  put({ id: "ops", calendarId: "alex", start: local(16, 7), zone: chicago, durationMs: "7200000" }),
  put({ id: "vendor", calendarId: "sam", start: local(16, 14), zone: london, tentative: true, durationMs: "3600000" }),
  { op: "defineHolidaySet", holidaySet: { id: "office", dates: [local(17).date] } },
];
const request: ProposeSlotsQuery = {
  meetingId: "sync", startMs: ms(16, 14), endMs: ms(16, 16), durationMs: "2700000", stepMs: "1800000",
  distinct: false, allowTentative: true, participants: [
    { calendarId: "alex", zone: chicago, basePpm: 950000, multipliers: { backToBack: 700000 } },
    { calendarId: "priya", zone: "+05:30", basePpm: 950000, hours: { startMinute: 420, endMinute: 1320 },
      burdenPpm: 123000, schedule: { holidaySets: ["office"], workweek: ["mo", "tu", "we", "th", "fr"] } },
    { calendarId: "sam", zone: london, optional: true, basePpm: 800000, multipliers: { tentative: 400000 } },
  ],
  rooms: [{ calendarId: "booth", capacity: 2 }, { calendarId: "hudson", capacity: 4 }, { calendarId: "lake", capacity: 12 }],
};

it("ranks Chicago, Kolkata and London on exact ppm and compares fork conflicts by occurrence", () => {
  const state = setup(...meetings);
  const ranked = kit.proposeSlots({ state, ...request });
  expect(ranked.proposals.map(p => [p.startMs, p.allRequiredPpm, p.optionalExpectedPpm, p.burdenPpm])).toEqual([
    [ms(16, 15), 902500, 800000, 123000], [ms(16, 14, 30), 902500, 320000, 0], [ms(16, 14), 631750, 320000, 0],
  ]);
  const [best, , early] = ranked.proposals;
  expect(best?.room).toEqual({ calendarId: "hudson", fit: "fits", capacity: 4 });
  expect(best?.burden).toEqual(["priya"]);
  expect(best?.people[2]?.reasons).toContainEqual(expect.objectContaining({ feature: "dstWeek" }));
  expect(early?.people[0]?.reasons).toContainEqual(expect.objectContaining({ feature: "backToBack" }));
  expect(kit.proposeSlots({ state, ...request, startMs: ms(17, 14), endMs: ms(17, 16) }).feasible).toBe(0);
  const range = { startMs: ms(16, 12), endMs: ms(16, 16) };
  const run = (edits: Edit[]) => kit.dryRunProposal({ state, edits, ...range });
  expect(run(best!.edits).delta).toMatchObject({ newHard: 0, newSoft: 0 });
  expect(run(early!.edits).delta).toMatchObject({ newHard: 0, newSoft: 1 });
  const clash = run([put({ calendarId: "alex", id: "overlap", start: local(16, 13), durationMs: "3600000" })]);
  expect(clash.delta.newHard).toBe(1);
  expect(kit.proposalDelta({ state: clash.state, target: state, ...range }).resolved).toEqual(clash.delta.added);
  expect(state.events).toHaveLength(2);
});

it("previews a booking as a tx-preserving continuation without writing a document", async () => {
  const brain = createWasmBrainPort(new WebAssembly.Module(
    readFileSync(new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm"))),
  ));
  const host = createDurableCalendar(module, {
    brain, storage: new MemoryStorage(), doc: "team", actor: "agent", sampleContext: () => ctx, authorize: () => true,
  });
  await host.create({ requestId: "init" });
  await host.apply({ requestId: "seed", baseTx: "0", edits: meetings });
  const { revision, proposals } = await host.proposeSlots(request);
  const { edits, startMs, endMs } = proposals[0]!;
  const preview = await host.dryRunProposal({ at: revision.tx, edits, startMs, endMs });
  expect(preview.delta.newHard).toBe(0);
  expect(preview.continuation.revision.tx).toBe("2");
  expect(await host.head()).toEqual(revision);
  await host.apply({ requestId: "book", baseTx: revision.tx, edits, ctx });
  expect(await host.head()).toEqual(preview.continuation.revision);
  expect((await host.activeAt({ instantMs: startMs, at: "1" })).count).toBe(0);
  expect((await host.activeAt({ instantMs: startMs })).count).toBe(4);
});
