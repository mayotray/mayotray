import type { CalendarEvent, CalendarEventInput, CivilDate, LocalDateTime, Zone } from "./types.js";

export function localDateTime(date: CivilDate, hour = 0, minute = 0, second = 0, millisecond = 0): LocalDateTime {
  return { date, hour, minute, second, millisecond };
}

export function calendarEvent({ solar, ...input }: CalendarEventInput): CalendarEvent {
  return {
    zone: "UTC", busy: true, policy: "reject", rrule: null, rdates: [], exdates: [], overrides: [], ...input,
    ...(solar === undefined ? {} : { solar: { ...solar, lat: String(solar.lat), lon: String(solar.lon) } }),
  };
}

export function tzifZone(id: string, bytes: Uint8Array): Zone {
  return { id, source: { mode: "tzif", bytes: Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("") } };
}
