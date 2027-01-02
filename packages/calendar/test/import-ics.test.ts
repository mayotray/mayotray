import { readFileSync } from "node:fs";
import { createWasmBrainPort, MemoryStorage } from "@mayotray/host";
import { CalendarError, createCalendar, createDurableCalendar, localDateTime } from "@mayotray/calendar";
import { exportIcs, IcsRefusal, importIcs } from "@mayotray/calendar/ics";
import { loadCalendarWasm } from "@mayotray/calendar/node";
import { expect, it } from "vitest";

const wasm = new WebAssembly.Module(loadCalendarWasm());
const kit = createCalendar(wasm);
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026f" };
const encoder = new TextEncoder();
const doc = (...blocks: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...blocks, "END:VCALENDAR", ""].join("\r\n");
const event = (uid: string, ...fields: string[]) => ["BEGIN:VEVENT", `UID:${uid}`, ...fields, "END:VEVENT"].join("\r\n");
const utc = (day: number, hour = 0, minute = 0) => String(Date.UTC(2027, 2, day, hour, minute));
const range = { startMs: utc(1), endMs: utc(31) };
const good = event("ok", "DTSTART:20270301T120000Z", "DURATION:PT1H");
const load = (text: string, partial = false) => importIcs(kit, { bytes: encoder.encode(text), ctx, partial });

it("imports original UTF-8 and canonical text through the same bounded guest codec", () => {
  const text = doc(event("visit\\,1", "DTSTART:20270301T090000Z", "DTEND:20270301T103000Z",
    "SUMMARY:Café 🌞", "\t in town: breakfast", "DESCRIPTION:First\\nsecond\\Nthird",
    "LOCATION:Room\\, East\\; Level 3", "CATEGORIES:Lunch\\, social,Work", "STATUS:TENTATIVE", "TRANSP:TRANSPARENT"));
  const { snapshot, losses } = importIcs(kit, { bytes: encoder.encode(text).buffer, ctx, calendarId: "team" });
  expect(losses).toEqual([]);
  expect(snapshot.events).toMatchObject([{ calendarId: "team", id: "visit,1", zone: "UTC", durationMs: "5400000",
    title: "Café 🌞 in town: breakfast", description: "First\nsecond\nthird", location: "Room, East; Level 3",
    categories: ["Lunch, social", "Work"], tentative: true, busy: false }]);
  expect(kit.validate({ state: snapshot })).toEqual({ tx: "0" });
  expect(kit.fromRows(kit.toRows(snapshot))).toEqual(snapshot);
  expect(kit.importIcs({ text, ctx, calendarId: "team" })).toEqual({ snapshot, losses });
  expect(importIcs(kit, { bytes: exportIcs(kit, { state: snapshot }).bytes, ctx })).toEqual({ snapshot, losses });
});

it("matches registered daylight rules, binds the exact zone bytes and resolves UTC exceptions", () => {
  const zone = [
    "BEGIN:VTIMEZONE", "TZID:America/Chicago", "BEGIN:DAYLIGHT", "DTSTART:20070311T020000",
    "TZOFFSETFROM:-0600", "TZOFFSETTO:-0500", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU", "END:DAYLIGHT",
    "BEGIN:STANDARD", "DTSTART:20071104T020000", "TZOFFSETFROM:-0500", "TZOFFSETTO:-0600",
    "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU", "END:STANDARD", "END:VTIMEZONE",
  ].join("\n");
  const series = event("shift", "DTSTART;TZID=\"America/Chicago\":20270313T090000",
    "DTEND;TZID=America/Chicago:20270313T100000", "RRULE:FREQ=DAILY;COUNT=3",
    "EXDATE:20270315T140000Z", "RDATE;TZID=America/Chicago:20270320T090000,20270319T090000");
  const { snapshot: state } = load(doc(series, zone));
  expect(state.zones).toMatchObject([{ id: "America/Chicago", source: { mode: "tzif", bytes: expect.stringMatching(/^545a/) } }]);
  expect(kit.expand({ state, ...range }).map(row => row.startMs)).toEqual([utc(13, 15), utc(14, 14), utc(19, 14), utc(20, 14)]);
  const mismatch = doc(zone.replace("BYDAY=2SU", "BYDAY=3SU"), series);
  expect(() => load(mismatch)).toThrow("InvalidIcs");
  expect(load(mismatch, true)).toMatchObject({
    snapshot: { events: [] }, losses: [{ code: "ZoneMismatch" }, { code: "InvalidZone" }],
  });
  const alias = series.replaceAll("America/Chicago", "Custom/Office");
  expect(() => load(doc(alias))).toThrow("InvalidIcs");
  const zones = [{ ...state.zones[0]!, id: "Custom/Office" }];
  const imported = kit.importIcs({ text: doc(alias), ctx, zones });
  expect(imported.snapshot.zones).toEqual(zones);
  expect(kit.expand({ state: imported.snapshot, ...range })).toEqual(kit.expand({ state, ...range }));
});

it("refuses a skipped RDATE unless partial import can report and remove just that value", () => {
  const rule = "FREQ=DAILY;COUNT=2";
  const clean = doc(event("gap", "DTSTART;TZID=America/Chicago:20270313T023000", "DURATION:PT1H",
    `RRULE:${rule}`, "RDATE;TZID=America/Chicago:20270317T023000", "EXDATE;TZID=America/Chicago:20270314T023000"));
  const input = clean.replace("20270317T023000", "20270317T023000,20270314T023000");
  const loss = { code: "InvalidDate", location: "/lines/8", detail: "Dropped RDATE 20270314T023000 in a local time gap" };
  expect(() => load(input)).toThrow(expect.objectContaining({ code: "InvalidIcs", details: { loss } }));
  const { snapshot, losses } = load(input, true);
  expect(losses).toEqual([loss]);
  expect(snapshot).toEqual(load(clean).snapshot);
  expect(kit.expand({ state: snapshot, ...range }).map(row => row.startMs))
    .toEqual([utc(13, 8, 30), utc(15, 7, 30), utc(17, 7, 30)]);
  expect(load(kit.exportIcs({ state: snapshot }))).toEqual({ snapshot, losses: [] });
});

it("reports and omits each skipped RDATE on partial rule export, independently of the TZif registry", () => {
  const zone = "Team/Office";
  const { snapshot: base } = load(doc(event("gap", "DTSTART;TZID=America/Chicago:20270313T023000", "DURATION:PT1H",
    "RRULE:FREQ=DAILY;COUNT=2", "EXDATE;TZID=America/Chicago:20270314T023000")));
  const local = (day: number, minute = 30) => localDateTime({ year: 2027, month: 3, day }, 2, minute);
  const rdates = [local(12), local(14, 15), local(14), local(17)];
  const { state } = kit.apply({ state: base, ctx, baseTx: base.tx, edits: [
    { op: "registerZone", zone: { ...base.zones[0]!, id: zone } },
    { op: "upsertEvent", event: { ...base.events[0]!, zone, rdates } },
  ] });
  expect(() => kit.exportIcs({ state })).toThrow("NonexistentLocalTime");
  expect(() => exportIcs(kit, { state })).toThrow(new IcsRefusal("LossyExport"));
  expect(() => exportIcs(kit, { state, partial: false })).toThrow(new IcsRefusal("LossyExport"));

  const artifact = exportIcs(kit, { state, partial: true });
  expect(artifact).toEqual(exportIcs(kit, { state, partial: true }));
  expect(artifact.losses).toEqual([
    { code: "NamedZoneRequiresRegistry", location: "/zones/1", detail: expect.any(String) },
    { code: "NonexistentRdate", location: "/events/0/rdates/1", detail: "Dropped RDATE 20270314T021500 in a local time gap" },
    { code: "NonexistentRdate", location: "/events/0/rdates/2", detail: "Dropped RDATE 20270314T023000 in a local time gap" },
  ]);
  const bytes = artifact.bytes;
  expect(() => importIcs(kit, { bytes, ctx })).toThrow(expect.objectContaining({
    code: "InvalidIcs", details: { loss: expect.objectContaining({ code: "InvalidZone" }) },
  }));
  const { snapshot, losses } = importIcs(kit, { bytes, ctx, zones: state.zones });
  expect(losses).toEqual([]);
  expect(snapshot.events).toEqual([{ ...state.events[0], rdates: [rdates[0], rdates[3]] }]);
  expect(state.events[0]?.rdates).toEqual(rdates);
  const occurrences = kit.expand({ state, ...range });
  expect(occurrences.map(row => row.startMs)).toEqual([utc(12, 8, 30), utc(13, 8, 30), utc(15, 7, 30), utc(17, 7, 30)]);
  expect(kit.expand({ state: snapshot, ...range })).toEqual(occurrences);
  const window = exportIcs(kit, { state, window: range, partial: true });
  expect(window.losses.map(loss => loss.code)).toEqual(["RecurrenceMaterialized", "LocalTimeMaterialized"]);
  expect(importIcs(kit, { bytes: window.bytes, ctx }).snapshot.events).toHaveLength(occurrences.length);

  const subsecond = { ...state, events: [{ ...state.events[0]!, rdates: [{ ...local(14), millisecond: 1 }] }] };
  expect(() => exportIcs(kit, { state: subsecond, partial: true })).toThrow("InvalidDate");
});

it("exports valid RDATEs using the snapshot zone and retains shifted, solar and repeated local times", () => {
  const start = "DTSTART;TZID=America/Chicago:20270313T023000";
  const skipped = "RDATE;TZID=America/Chicago:20270314T023000";
  const repeated = "RDATE;TZID=America/Chicago:20271107T013000";
  const fixed = doc("BEGIN:VTIMEZONE", "TZID:America/Chicago", "BEGIN:STANDARD", "DTSTART:00010101T000000",
    "TZOFFSETFROM:-0600", "TZOFFSETTO:-0600", "END:STANDARD", "END:VTIMEZONE",
    event("fixed", start, "DURATION:PT1H", skipped));
  const { snapshot: baseline } = load(doc(event("fold", start, "DURATION:PT1H")));
  const pinned = [{ id: "America/Chicago", source: { mode: "fixed", offset: "-06:00" } }] as const;
  const { snapshot: fixedState } = kit.importIcs({ text: fixed, ctx, zones: [...pinned] });
  const artifact = exportIcs(kit, { state: fixedState });
  expect(artifact.losses).toEqual([]);
  expect(importIcs(kit, { bytes: artifact.bytes, ctx, zones: [...pinned] }).snapshot.events).toEqual(fixedState.events);

  for (const [rdate, extension] of [
    [skipped, "X-MAYOTRAY-GAP:SHIFT"],
    [skipped, 'X-MAYOTRAY-SOLAR:{"at":"sunset"\\,"lat":"41.8781"\\,"lon":"-87.6298"}'],
    [repeated, "X-MAYOTRAY-POLICY:REJECT"],
  ] as const) {
    const { snapshot: state } = kit.importIcs({ text: doc(event("valid", start, "DURATION:PT1H", rdate, extension)),
      ctx, zones: baseline.zones });
    const result = exportIcs(kit, { state, partial: true });
    expect(result.losses.map(loss => loss.code)).toEqual(["NamedZoneRequiresRegistry"]);
    expect(new TextDecoder().decode(result.bytes)).toBe(kit.exportIcs({ state }));
    expect(importIcs(kit, { bytes: result.bytes, ctx, zones: state.zones }).snapshot.events).toEqual(state.events);
  }
});

it("keeps nominal RDATEs in a skipped hour when shift or solar timing supplies the instant", () => {
  const rdate = localDateTime({ year: 2027, month: 3, day: 14 }, 2, 30);
  const fields = ["DTSTART;TZID=America/Chicago:20270313T023000", "DURATION:PT1H", "RDATE;TZID=America/Chicago:20270314T023000"];
  const shifted = load(doc(event("shift", ...fields, "X-MAYOTRAY-GAP:SHIFT")));
  expect(shifted.losses).toEqual([]);
  expect(shifted.snapshot.events[0]?.rdates).toEqual([rdate]);
  expect(kit.expand({ state: shifted.snapshot, ...range })[1]).toMatchObject({
    recurrenceId: rdate, startMs: utc(14, 8, 30),
  });
  const solar = load(doc(event("solar", ...fields,
    'X-MAYOTRAY-SOLAR:{"at":"sunset"\\,"lat":"41.8781"\\,"lon":"-87.6298"}')));
  expect(solar.losses).toEqual([]);
  expect(solar.snapshot.events[0]?.rdates).toEqual([rdate]);
  expect(kit.expand({ state: solar.snapshot, ...range })[1]?.recurrenceId).toEqual(rdate);
});

it("round-trips nominal RDATEs in a repeated hour in strict and partial mode", () => {
  const date = localDateTime({ year: 2027, month: 11, day: 7 }, 1, 30);
  const { snapshot: base } = load(doc(event("shift", "DTSTART;TZID=America/Chicago:20270301T090000", "DURATION:PT1H")));
  for (const exdates of [[], [date]]) {
    const { state } = kit.apply({ state: base, ctx, baseTx: base.tx, edits: [
      { op: "upsertEvent", event: { ...base.events[0]!, policy: "reject", rdates: [date], exdates } },
    ] });
    const text = kit.exportIcs({ state });
    for (const partial of [false, true]) {
      const { snapshot, losses } = load(text, partial);
      expect(losses).toEqual([]);
      expect(snapshot.events).toEqual(state.events);
      const expand = () => kit.expand({ state: snapshot, startMs: utc(1), endMs: String(Date.UTC(2027, 11, 1)) });
      if (!exdates.length) expect(expand).toThrow("AmbiguousLocalTime");
      else expect(expand()).toMatchObject([{ eventId: "shift", startMs: utc(1, 15) }]);
    }
  }
});

it("pairs out-of-order replacements and cancellations without resurrecting a cancelled series", () => {
  const text = doc(
    event("weekly", "RECURRENCE-ID:20270308T090000Z", "DTSTART:20270309T110000Z", "DURATION:PT45M"),
    event("weekly", "DTSTART:20270301T090000Z", "DURATION:PT1H", "RRULE:FREQ=WEEKLY;COUNT=3"),
    event("weekly", "RECURRENCE-ID:20270315T090000Z", "STATUS:CANCELLED"),
    event("off", "DTSTART;VALUE=DATE:20270301", "STATUS:CANCELLED"),
  );
  const { snapshot: state, losses } = load(text);
  expect(losses).toEqual([]);
  expect(state.events[1]?.overrides).toMatchObject([{ replacement: { durationMs: "2700000" } }, { replacement: null }]);
  const slots = kit.expand({ state, ...range });
  expect(slots).toMatchObject([{ startMs: utc(1, 9) },
    { startMs: utc(9, 11), recurrenceId: localDateTime({ year: 2027, month: 3, day: 8 }, 9) }]);
  expect(kit.trace({ state, eventId: "off", recurrenceId: state.events[0]!.start })).toMatchObject({ exists: false, reason: "cancelled" });
  const round = load(kit.exportIcs({ state }));
  expect(kit.expand({ ...range, state: round.snapshot })).toEqual(slots);
});

it("strictly refuses unsupported content and accounts for each ignored component and invalid record in partial mode", () => {
  const alarm = ["BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:not the event", "END:VALARM"].join("\r\n");
  const text = doc("BEGIN:VTODO", "UID:task", "END:VTODO", event("keep", "DTSTART;VALUE=DATE:20270313",
    "SUMMARY;LANGUAGE=en:Retreat", "X-COLOR:red", alarm),
    event("bad", "DTSTART;VALUE=DATE:20270230"), event("x", "DTSTART:20270101T000000Z", "DURATION:PT1H", "RRULE:FREQ=HOURLY"));
  expect(() => load(text)).toThrow(expect.objectContaining({
    code: "InvalidIcs", details: { loss: { code: "UnsupportedComponent", location: "/lines/3", detail: "Dropped VTODO component" } },
  }));
  const partial = load(text, true);
  expect(partial).toEqual(load(text, true));
  expect(partial.snapshot.events).toMatchObject([{ id: "keep", allDay: true, durationMs: "86400000", title: "Retreat" }]);
  expect(partial.snapshot.events[0]?.description).toBeUndefined();
  expect(partial.losses.map(x => x.code).sort()).toEqual([
    "InvalidDate", "InvalidRule", "UnsupportedComponent", "UnsupportedComponent", "UnsupportedParameter", "UnsupportedProperty",
  ]);
  for (const { location, detail } of partial.losses) {
    expect(location).toMatch(/^\/lines\/[1-9][0-9]*$/);
    expect(detail.length).toBeGreaterThan(0);
  }
});

it("does not guess zones or durations, drop broken rules, or overwrite duplicate UIDs silently", () => {
  const text = doc(good, good, event("free", "DTSTART:20270313T090000", "DURATION:P1D"),
    event("zone", "DTSTART;TZID=Unregistered/City:20270313T090000", "DURATION:PT1H"),
    event("orphan", "RECURRENCE-ID:20270315T090000Z", "STATUS:CANCELLED"),
    event("invalid", "DTSTART:20270313T090000Z", "DTEND:20270313T080000Z"),
    event("bad", "DTSTART:20270313T090000Z", "DURATION:PT1M", "EXDATE;VALUE=DATE:20270313"));
  expect(() => load(text)).toThrow(CalendarError);
  const result = load(text, true);
  expect(result.snapshot.events.map(e => e.id)).toEqual(["free", "ok"]);
  expect(result.losses.map(l => l.code).sort()).toEqual([
    "DuplicateUid", "FloatingTime", "InvalidDate", "InvalidDuration", "InvalidOverride", "InvalidZone",
  ]);
});

it("canonicalizes state keys, rejects duplicate or malformed custom JSON and validates native all-day edits", () => {
  const source = (value: string) => doc(event("day", "DTSTART;VALUE=DATE:20270301", `X-MAYOTRAY-STATE;VALUE=TEXT:${value}`));
  const { snapshot: state } = load(source('{"set":{"z":"one"\\,"a":"two"}}'));
  expect(state.events[0]?.state).toEqual({ priority: 0, set: { a: "two", z: "one" } });
  expect(() => load(source('{"set":{"x":"a","x":"b"}}'))).toThrow("InvalidIcs");
  expect(() => load(source("[".repeat(50)))).toThrow("InvalidIcs");
  expect(() => kit.apply({ state, ctx, baseTx: "0", edits: [
    { op: "upsertEvent", event: { ...state.events[0]!, durationMs: "1" } },
  ] })).toThrow("InvalidEdit");
  expect(() => kit.apply({ state, ctx, baseTx: "0", edits: [
    { op: "addException", eventId: "day", recurrenceId: localDateTime({ year: 2027, month: 3, day: 1 }, 1) },
  ] })).toThrow("InvalidEdit");
  expect(kit.validate({ state })).toEqual({ tx: "0" });
});

it("refuses corrupt bytes, options, malformed components and budgets in either mode", () => {
  const bytes = encoder.encode(doc(good));
  expect(() => importIcs(kit, { bytes, ctx, partial: 1 } as never)).toThrow(IcsRefusal);
  expect(() => importIcs(kit, { bytes, ctx, extra: true } as never)).toThrow(IcsRefusal);
  expect(() => importIcs(kit, { bytes, ctx, get partial(): boolean { throw Error("getter"); } })).toThrow(IcsRefusal);
  for (const partial of [true, false]) {
    expect(() => importIcs(kit, { bytes: new Uint8Array([255]), ctx, partial })).toThrow("InvalidUtf8");
    expect(() => importIcs(kit, { bytes: new Uint8Array(2097153), ctx, partial })).toThrow("LimitExceeded");
    expect(() => load(doc("BEGIN:VEVENT", "END:VTODO"), partial)).toThrow("InvalidIcs");
    expect(() => load(doc("X-A:" + "x".repeat(65533)), partial)).toThrow("LimitExceeded");
    expect(() => load(doc(good).repeat(2), partial)).toThrow("InvalidIcs");
  }
  expect(load("\ufeff" + doc(good), true).losses).toMatchObject([{ code: "Utf8Bom" }]);
  expect(() => load(doc("X-A:test\n".repeat(8193)), true)).toThrow("LimitExceeded");
});

it("enforces native event and byte limits without truncating a partial import", () => {
  const entries = Array.from({ length: 4096 }, (_, i) => event(`${i}`, "DTSTART;VALUE=DATE:20270313"));
  expect(load(doc(...entries)).snapshot.events).toHaveLength(4096);
  expect(() => load(doc(...entries, good), true)).toThrow("LimitExceeded");
  const wide = doc(...Array.from({ length: 3200 }, (_, i) =>
    event(`${i}`, "DTSTART;VALUE=DATE:20270313", `SUMMARY:${"x".repeat(440)}`)));
  expect(wide.length).toBeLessThan(2097152);
  expect(() => load(wide, true)).toThrow("LimitExceeded");
});

it("round-trips multi-year holiday and multi-calendar corporate schedules through native snapshots", () => {
  const holidays = Array.from({ length: 317 }, (_, i) => {
    const day = new Date(Date.UTC(2020, 0, 1 + i * 9)).toISOString().slice(0, 10).replaceAll("-", "");
    return event(`${day}@example.org`, `DTSTART;VALUE=DATE:${day}`, "DTSTAMP:20261201T000000Z",
      "CLASS:PUBLIC", "SEQUENCE:0", "STATUS:CONFIRMED", "TRANSP:TRANSPARENT", `SUMMARY:Holiday ${i}`,
      "DESCRIPTION:Regional holiday\\nOffices clo", " sed", "LAST-MODIFIED:20261101T000000Z");
  });
  const imported = load(doc("CALSCALE:GREGORIAN", "METHOD:PUBLISH", "X-WR-CALNAME:Office holidays", ...holidays), true);
  expect(imported.snapshot.events).toHaveLength(317);
  expect(imported.snapshot.events.every(e => e.allDay && !e.busy && e.description?.endsWith("closed"))).toBe(true);
  expect(imported.losses).toHaveLength(317);
  expect(imported.losses.every(item => item.detail === "Dropped LAST-MODIFIED")).toBe(true);
  expect(load(kit.exportIcs({ state: imported.snapshot })).snapshot.events).toEqual(imported.snapshot.events);
  const meetings = Array.from({ length: 1000 }, (_, i) => event(`session-${i}`, `SUMMARY:Meeting ${i}`,
    "DTSTART:20270301T140000Z", "DURATION:PT30M", `X-MAYOTRAY-CALENDAR;VALUE=TEXT:team-${i % 20}`,
    ...(i < 60 ? ["RRULE:FREQ=WEEKLY;COUNT=10"] : [])));
  const { snapshot, losses } = load(doc(...meetings));
  expect(losses).toEqual([]);
  expect(snapshot.calendars).toHaveLength(20);
  expect(snapshot.events).toHaveLength(1000);
  expect(kit.expand({ state: snapshot, ...range })).toHaveLength(1240);
  const exported = kit.exportIcs({ state: snapshot });
  expect(kit.exportIcs({ state: load(exported).snapshot })).toBe(exported);
});

it("inspects an import at a durable revision and journals only approved native edits", async () => {
  const brain = createWasmBrainPort(new WebAssembly.Module(
    readFileSync(new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm"))),
  ));
  const host = createDurableCalendar(wasm, {
    brain, storage: new MemoryStorage(), doc: "ics", actor: "calendar", sampleContext: () => ctx, authorize: () => true,
  });
  await host.create({ requestId: "create" });
  const text = doc(event("all", "DTSTART;VALUE=DATE:20270302", "LOCATION:Main office"));
  const { revision, snapshot, losses } = await host.importIcs({ text, at: "0" });
  expect(losses).toEqual([]);
  expect(await host.head()).toEqual(revision);
  await host.apply({ requestId: "publish", baseTx: revision.tx, edits: [
    { op: "createCalendar", calendar: snapshot.calendars[0]! }, { op: "upsertEvent", event: snapshot.events[0]! },
  ] });
  expect((await host.read()).state.events).toEqual(snapshot.events);
  expect((await host.read({ at: "0" })).state.events).toEqual([]);
});
