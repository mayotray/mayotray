import { HostError } from "@mayotray/host";

/** Resolve relative dates once on the host. Save these bounds with the query for reproducible replay. */
export function reviewPeriods(nowMs: string, timeZone: string, weekStartsOn = 1) {
  const now = Number(nowMs);
  if (!timeZone || !Number.isInteger(weekStartsOn) || weekStartsOn < 0 || weekStartsOn > 6 ||
      !Number.isSafeInteger(now) || now < 0 || now > 253402214400000 || String(now) !== nowMs) {
    throw new HostError("InvalidRequest");
  }
  const format = new Intl.DateTimeFormat("en-US", { timeZone, calendar: "iso8601", numberingSystem: "latn",
    year: "numeric", month: "numeric", day: "numeric" });
  // Use a UTC date solely as a civil-day ordinal. Resolve each boundary separately in the requested zone.
  function civil(instant: number) {
    const parts = Object.fromEntries(format.formatToParts(instant).map(p => [p.type, Number(p.value)]));
    return Date.UTC(parts.year!, parts.month! - 1, parts.day!);
  }
  function boundary(ordinal: number) {
    let low = ordinal - 86400000, high = ordinal + 86400000;
    while (low < high) {
      const mid = low + Math.floor((high - low) / 2);
      if (civil(mid) < ordinal) low = mid + 1;
      else high = mid;
    }
    if (low < 0 || civil(low) !== ordinal) throw new HostError("CalendarBoundaryUnavailable");
    return String(low);
  }
  const today = new Date(civil(now));
  const start = today.getTime() - ((today.getUTCDay() + 7 - weekStartsOn) % 7) * 86400000;
  const month = (offset: number) => boundary(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + offset, 1));
  return { nowMs, timeZone, weekStartsOn,
    previousWeek: { startMs: boundary(start - 7 * 86400000), endMs: boundary(start) },
    nextMonth: { startMs: month(1), endMs: month(2) } };
}
