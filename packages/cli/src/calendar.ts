import { calendarWasmUrl, createCalendar, type CalendarKit, type Edit, type Interval, type Snapshot, type TraceQuery } from "@mayotray/calendar";
import { digest, json, preview, requireDomain, requireInput, wasm, type Options, type Report, type Row } from "./contract.js";
import { canonical } from "@mayotray/host";

export function ics(input: string, args: Options): Report {
  requireInput(args.verb === "inspect", "ICS supports inspect only; use a calendar snapshot for calculations");
  const lines = input.replace(/\r?\n[ \t]/g, "").trimEnd().split(/\r?\n/, 200_001);
  requireInput(lines.length <= 200_000, "Too many iCalendar lines");
  requireInput(lines[0] === "BEGIN:VCALENDAR" && lines.at(-1) === "END:VCALENDAR" && !input.includes("\0"),
    "Expected VCALENDAR");
  const stack: string[] = [];
  const items = [];
  let event: Record<string, string> = {};
  let zones = 0;
  let version = false;
  for (const [index, line] of lines.entries()) {
    const match = /^([A-Z0-9-]+)(?:;(?:[^":]|"[^"]*")*)?:(.*)$/i.exec(line);
    requireInput(match, "Invalid iCalendar content line");
    const key = match[1]!.toUpperCase();
    const value = match[2]!;
    if (key === "BEGIN") {
      requireInput(stack.length < 32 && (stack.length === 0) === (value === "VCALENDAR"), "Invalid component nesting");
      stack.push(value);
      if (value === "VTIMEZONE") zones++;
      if (value === "VEVENT") {
        requireInput(stack.length === 2, "Invalid VEVENT nesting");
        event = {};
      }
    } else if (key === "END") {
      requireInput(stack.pop() === value && (stack.length || index === lines.length - 1), "Mismatched iCalendar component");
      if (value === "VEVENT") {
        requireInput(event.UID && (event.DTSTART || event["RECURRENCE-ID"]), "Expected VEVENT UID and start");
        items.push({ uid: event.UID, start: event.DTSTART ?? null, end: event.DTEND ?? event.DURATION ?? null,
          title: event.SUMMARY ?? "", rule: event.RRULE ?? null });
      }
    } else if (stack.at(-1) === "VEVENT") event[key] = value;
    else if (stack.length === 1 && key === "VERSION" && value === "2.0") version = true;
  }
  requireInput(version && !stack.length, "Expected a complete iCalendar 2.0 document");
  return { summary: "calendar · ICS components", digest: digest(lines), items, counts: { events: items.length, zones } };
}

function shiftsIn(kit: CalendarKit, state: Snapshot, window: Interval) {
  const list = kit.expand({ state, ...window });
  const byId = new Map(state.events.map(e => [e.id, e]));
  const shifts: Row[] = [];
  let traces = 0;
  for (const { eventId, recurrenceId, startMs } of list) {
    const event = byId.get(eventId)!;
    if (event.gap === "shift" && !event.solar && event.zone !== "UTC") {
      requireInput(++traces <= 256, "Too many DST traces in audit window");
      const trace = kit.trace({ state, eventId, recurrenceId });
      if (trace.reason === "shifted") {
        shifts.push({ reason: "shifted", eventId, startMs, recurrenceId });
      }
    }
  }
  return { occurrences: list.length, shifts };
}

export function calendar(state: Snapshot, args: Options): Report {
  const kit = createCalendar(wasm(calendarWasmUrl));
  kit.validate({ state });
  const hash = digest(state);
  if (args.verb === "inspect") return { summary: `calendar · tx ${state.tx}`, digest: hash, items: state.calendars,
    counts: { calendars: state.calendars.length, events: state.events.length, zones: state.zones.length } };
  if (args.verb === "trace") {
    const target = args.target!;
    const event = state.events.find(e => e.id === target);
    requireDomain(event || target.startsWith("{"), "Unknown event");
    const query = event ? { eventId: target, recurrenceId: event.start } : json(target) as TraceQuery;
    const trace = kit.trace({ ...query, state });
    return { summary: "calendar · instance trace", digest: hash, items: [{ ...query, ...trace }] };
  }
  requireInput(args.time !== undefined, "Calendar audit, impact and preview require --time UTC");
  const window = { startMs: String(args.time), endMs: String(BigInt(args.time) + 86_400_000n) };
  if (args.verb === "impact") {
    const target = args.target!;
    const ids = new Set(state.events.filter(e => [e.id, e.calendarId, e.zone].includes(target)).map(e => e.id));
    requireDomain(ids.size || state.calendars.some(c => c.id === target) || state.zones.some(z => z.id === target),
      "Unknown calendar, event or zone");
    const occurrences = kit.expand({ state, ...window }).filter(o => ids.has(o.eventId));
    const items: Row[] = [...occurrences];
    if (args.set) {
      const { delta } = kit.dryRunProposal({ state, ...window, edits: [json(args.set) as Edit] });
      for (const change of ["added", "resolved"] as const) {
        for (const pair of delta[change]) items.push({ change, ...pair });
      }
    } else {
      const { added } = kit.proposalDelta({ state: kit.init({ ctx: state.ctx }).state, target: state, ...window });
      for (const pair of added) {
        if (ids.has(pair.eventId) || ids.has(pair.otherEventId)) items.push({ change: "existing", ...pair });
      }
    }
    return { summary: `calendar · 24h target occurrences and ${args.set ? "proposal delta" : "conflicts"}`,
      digest: hash, items, counts: { occurrences: occurrences.length, conflicts: items.length - occurrences.length } };
  }
  const { occurrences, shifts } = shiftsIn(kit, state, window);
  if (args.verb === "audit") {
    const { added } = kit.proposalDelta({ state: kit.init({ ctx: state.ctx }).state, target: state, ...window });
    const items = [...shifts, ...added.map(pair => ({ reason: "conflict", ...pair }))];
    return { summary: `calendar · 24h from ${args.time}`, digest: hash, items,
      counts: { occurrences, shifts: shifts.length, conflicts: added.length }, ...(items.length && { severity: "error" }) };
  }
  const { state: next, diff, delta } = kit.dryRunProposal({ state, ...window,
    edits: [json(args.set!) as Edit] });
  const existing = new Set(shifts.map(canonical));
  const added = shiftsIn(kit, next, window).shifts.filter(item => !existing.has(canonical(item)));
  const previous = new Set(state.zones.map(zone => zone.id));
  const changes = [...diff.changedEvents, ...diff.changedCalendars, ...diff.changedHolidaySets,
    ...next.zones.filter(z => !previous.has(z.id)).map(zone => ({ id: zone.id, before: null, after: zone }))];
  return { ...preview(state, diff, () => calendar(next, { ...args, verb: "audit" })),
    summary: `calendar · preview 24h from ${args.time}`,
    items: [...changes, ...added, ...delta.added.map(pair => ({ reason: "conflict", ...pair }))],
    counts: { affected: changes.length, newConflicts: delta.added.length, resolvedConflicts: delta.resolved.length,
      newShifts: added.length } };
}
