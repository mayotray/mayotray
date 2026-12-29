import { CalendarError, calendarWasmUrl, createCalendar, type CalendarKit, type Edit, type Interval, type Snapshot, type TraceQuery } from "@mayotray/calendar";
import { importIcs } from "@mayotray/calendar/ics";
import { context, digest, json, preview, requireDomain, requireInput, text, wasm, type Options, type Report, type Row } from "./contract.js";
import { canonical } from "@mayotray/host";

export function ics(bytes: Uint8Array, args: Options): Report {
  requireInput(args.verb === "inspect" || args.verb === "audit", "ICS supports inspect and audit only");
  const components = args.verb === "inspect" && !args.partial;
  const kit = createCalendar(wasm(calendarWasmUrl));
  const { snapshot, losses } = importIcs(kit, { bytes, ctx: context, partial: components || !!args.partial });
  if (!components) {
    requireDomain(snapshot.events.length || snapshot.zones.length || losses.length, "InvalidIcs");
    return { summary: "calendar · ICS import", digest: digest(snapshot), items: snapshot.events, losses,
      counts: { events: snapshot.events.length, zones: snapshot.zones.length } };
  }
  const lines: string[] = [];
  const instants = new Set<string>();
  const masters = new Set<string>();
  const items = [];
  let zones = 0;
  let event: Record<string, string> | undefined;
  let location = "";
  const physical = text(bytes).trimEnd().split(/\r?\n/);
  for (let i = 0; i < physical.length; i++) {
    const at = i + 1;
    let line = physical[i]!;
    while (/^[ \t]/.test(physical[i + 1] ?? "")) line += physical[++i]!.slice(1);
    lines.push(line);
    const match = /^([A-Z0-9-]+)(?:;(?:[^":]|"[^"]*")*)?:(.*)$/i.exec(line);
    requireInput(match, "Invalid iCalendar content line");
    const key = match[1]!.toUpperCase();
    const value = match[2]!;
    if (key === "BEGIN") {
      if (value.toUpperCase() === "VTIMEZONE") zones++;
      if (value.toUpperCase() === "VEVENT") {
        event = {};
        location = `/lines/${at}`;
      }
    } else if (event && key === "END" && value.toUpperCase() === "VEVENT") {
      requireDomain(event.UID && (event["RECURRENCE-ID"] || !masters.has(event.UID)), "InvalidIcs");
      if (!event["RECURRENCE-ID"]) masters.add(event.UID);
      const end = event.DTEND ?? event.DURATION ?? null;
      if (end === null) instants.add(location);
      items.push({ uid: event.UID, start: event.DTSTART ?? null, end, title: event.SUMMARY ?? "", rule: event.RRULE ?? null });
      event = undefined;
    } else if (event) event[key] = value;
  }
  const loss = losses.find(item => !(item.code === "InvalidDuration" && instants.has(item.location)));
  if (loss) throw new CalendarError("InvalidIcs", { loss });
  requireInput(items.length || zones, "Expected an iCalendar component");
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
