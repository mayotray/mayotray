import assert from "node:assert/strict";
import { calendarEvent, localDateTime, tzifZone } from "@mayotray/calendar";
import type { BusinessSchedule, CalendarEventInput, CalendarKit, Edit, Occurrence, Snapshot } from "@mayotray/calendar";

export const zone = "America/Chicago";
const chicagoTzif = "545a69663200000000000000000000000000000000000000000000000000000000000000000000010000000100000000000000545a696632000000000000000000000000000000000000000000000000000000000000040000000200000008000000006b36ec80000000006b964900000000006ccffff0000000006d18200000010000ffffaba00004ffffb9b0010043445400435354000a0a";
const local = (day: number, hour = 0, minute = 0) => localDateTime({ year: 2027, month: 3, day }, hour, minute);
export const utc = (day: number, hour = 0, minute = 0) => String(Date.UTC(2027, 2, day, hour, minute));
export const toIso = (ms: string) => new Date(Number(ms)).toISOString();
export const window = { startMs: utc(13, 6), endMs: utc(17, 5) };
export const minuteMs = 60_000;
export const appointmentMs = String(60 * minuteMs);
export const holiday = local(15).date;
export const gapRecurrence = local(14, 2, 30);
export const businessSchedule: BusinessSchedule = {
  holidaySets: ["site-closures"], workweek: ["sa", "su", "mo", "tu"],
};

const put = (input: CalendarEventInput): Edit => ({ op: "upsertEvent", event: calendarEvent({ zone, ...input }) });
const calendars = [
  ["studio", "Lakeside fleet service"], ["riley", "Riley (lead mechanic)"], ["maya", "Maya (service assistant)"],
  ["devon", "Devon (contract mechanic)"], ["stand", "Single-person workstand"], ["bay", "Fleet assessment bay"],
] as const;
const dayShift = {
  start: local(13, 8), durationMs: String(240 * minuteMs), busy: false,
  rrule: "FREQ=DAILY;COUNT=4", exdates: [local(15, 8)],
};
const job = (id: string, calendarId: string, day: number, hour: number) =>
  put({ id: `${id}:${calendarId}`, calendarId, title: "Fleet safety assessment", start: local(day, hour), durationMs: appointmentMs });

export const roster: Edit[] = [
  { op: "registerZone", zone: tzifZone(zone, Buffer.from(chicagoTzif, "hex")) },
  ...calendars.map(([id, name]): Edit => ({ op: "createCalendar", calendar: { id, name } })),
  { op: "defineHolidaySet", holidaySet: { id: "site-closures", dates: [holiday] } },
  put({ ...dayShift, id: "open", calendarId: "studio", title: "Workshop open" }),
  put({ ...dayShift, id: "shift-riley", calendarId: "riley", title: "Lead mechanic shift" }),
  put({ ...dayShift, id: "shift-maya", calendarId: "maya", title: "Service assistant shift" }),
  put({
    id: "shift-night-check", calendarId: "riley", title: "Overnight battery safety check",
    start: local(13, 2, 30), durationMs: appointmentMs, rrule: "FREQ=DAILY;COUNT=2", gap: "shift",
  }),
  put({
    id: "supplier-hold", calendarId: "maya", title: "Tentative supplier handoff",
    start: local(14, 9), durationMs: appointmentMs, tentative: true,
  }),
  put({
    id: "parts-intake", calendarId: "riley", title: "Confirmed parts intake",
    start: local(16, 10), durationMs: appointmentMs,
  }),
  job("job-harbor", "riley", 13, 9), job("job-harbor", "bay", 13, 9),
];

export const staffingPlans = [
  {
    id: "add-contractor",
    edits: [
      put({
        id: "shift-devon", calendarId: "devon", title: "Contract mechanic callout",
        start: local(14, 8), durationMs: String(120 * minuteMs), busy: false,
      }),
      job("job-couriers", "devon", 14, 9), job("job-couriers", "bay", 14, 9),
    ],
  },
  {
    id: "trim-weekday-shift",
    edits: [
      { op: "addException", eventId: "shift-maya", recurrenceId: local(16, 8) },
      job("job-couriers", "riley", 16, 10), job("job-couriers", "bay", 16, 10),
    ],
  },
] satisfies { id: string; edits: Edit[] }[];

export type Metrics = {
  scheduledMinutes: number;
  weekendEmployeeMinutes: number;
  contractorMinutes: number;
  bookedMinutes: number;
  bookedSlots: number;
  operatingDays: number;
};

export function projectMetrics(state: Snapshot, occurrences: Occurrence[]): Metrics {
  const metrics: Metrics = {
    scheduledMinutes: 0, weekendEmployeeMinutes: 0, contractorMinutes: 0,
    bookedMinutes: 0, bookedSlots: 0, operatingDays: 0,
  };
  const events = new Map(state.events.map(event => [event.id, event]));
  for (const occurrence of occurrences) {
    const { eventId, calendarId, recurrenceId } = occurrence;
    const minutes = (Math.min(Number(window.endMs), Number(occurrence.endMs)) -
      Math.max(Number(window.startMs), Number(occurrence.startMs))) / minuteMs;
    assert.ok(Number.isSafeInteger(minutes) && minutes > 0, "use exact elapsed minutes");
    if (eventId.startsWith("shift-")) {
      metrics.scheduledMinutes += minutes;
      const { year, month, day } = recurrenceId.date;
      const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
      if (calendarId === "devon") metrics.contractorMinutes += minutes;
      else if (weekday === 0 || weekday === 6) metrics.weekendEmployeeMinutes += minutes;
    } else if (eventId.startsWith("job-") && (calendarId === "riley" || calendarId === "devon")) {
      assert.ok(occurrence.busy && !events.get(eventId)?.tentative, "only confirmed lead assignments are billable");
      metrics.bookedMinutes += minutes;
      metrics.bookedSlots++;
    } else if (eventId === "open") {
      metrics.operatingDays++;
    }
  }
  return metrics;
}

export function bookingInquiry(kit: CalendarKit, state: Snapshot, occurrences: Occurrence[]) {
  const opening = occurrences.find(o => o.eventId === "open" && o.recurrenceId.date.day === 14);
  const shift = occurrences.find(o => o.eventId === "shift-riley" && o.recurrenceId.date.day === 14);
  assert.ok(opening && shift);
  const inquiry = {
    meetingId: "job-northside",
    title: "Northside fleet safety assessment",
    startMs: String(Math.max(Number(opening.startMs) + minuteMs * 60, Number(shift.startMs))),
    endMs: String(Math.min(Number(opening.endMs), Number(shift.endMs))),
    durationMs: appointmentMs,
    stepMs: appointmentMs,
    allowTentative: true,
    participants: [
      { calendarId: "riley", zone, basePpm: 950_000, schedule: businessSchedule },
      { calendarId: "maya", zone, optional: true, basePpm: 850_000, multipliers: { tentative: 400_000 } },
    ],
    rooms: [{ calendarId: "stand", capacity: 1 }, { calendarId: "bay", capacity: 2 }],
  };
  const result = kit.proposeSlots({ state, ...inquiry });
  const closed = kit.proposeSlots({ state, ...inquiry, startMs: utc(15, 14), endMs: utc(15, 17) });
  assert.equal(closed.searched, 3);
  assert.equal(closed.feasible, 0, "the named holiday closes the required mechanic's schedule");
  assert.deepEqual(result.proposals.map(p => [p.startMs, p.allRequiredPpm, p.optionalExpectedPpm]), [
    [utc(14, 15), 950_000, 850_000], [utc(14, 16), 950_000, 850_000], [utc(14, 14), 950_000, 340_000],
  ]);
  const [best, , lower] = result.proposals;
  assert.ok(best && lower);
  assert.equal(best.room?.calendarId, "bay");
  assert.ok(lower.people.some(person => person.reasons.some(reason => reason.feature === "tentative")));
  return { result, best, closed };
}
