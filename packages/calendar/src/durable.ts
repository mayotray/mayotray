import { bindStore, createDurableHost } from "@mayotray/host";
import type { DurableHostOptions, ResolveKit } from "@mayotray/host";
import { createCalendar } from "./kit.js";
import type { DryRunQuery } from "./kit.js";
import { calendar, event, fields, holidaySet, tx, zone } from "./protocol.js";
import type { ActiveAtQuery, NextTransitionsQuery } from "./state.js";
import type { ProposeSlotsQuery } from "./proposals.js";
import { compareId } from "./rows.js";
import type {
  BusinessDaysQuery, Calendar, CalendarEvent, Change, CompletionQuery, ConflictQuery, Edit, ExportIcsQuery,
  FreeBusyQuery, HolidaySet, ImportIcsQuery, Interval, MutationDiff, Snapshot, SolarTimesQuery, TraceQuery, Tx, WasmSource, Zone,
} from "./types.js";

export type CalendarJournalChange =
  | ({ kind: "calendar" } & Change<Calendar>)
  | ({ kind: "event" } & Change<CalendarEvent>)
  | ({ kind: "holidaySet" } & Change<HolidaySet>)
  | ({ kind: "zone" } & Change<Zone>);

export type CalendarJournalDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  changedInputs: CalendarJournalChange[];
  recomputedDependents: [];
};

type HostOptions = DurableHostOptions<Snapshot, Edit, CalendarJournalDiff, never>;
export type DurableKitOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };
export type DurableCalendarOptions = { wasm: WasmSource; store: DurableKitOptions };

function sameZone(a: Zone, b: Zone): boolean {
  return a.source.mode === "fixed"
    ? b.source.mode === "fixed" && a.source.offset === b.source.offset
    : b.source.mode === "tzif" && a.source.bytes === b.source.bytes;
}

function journal(before: Snapshot, state: Snapshot, diff: MutationDiff | CalendarJournalDiff): CalendarJournalDiff {
  if ("changedInputs" in diff) return diff;
  const previous = new Map(before.zones.map(zone => [zone.id, zone]));
  const next = new Map(state.zones.map(zone => [zone.id, zone]));
  const changedInputs: CalendarJournalChange[] = [
    ...diff.changedCalendars.map(change => ({ ...change, kind: "calendar" as const })),
    ...diff.changedEvents.map(change => ({ ...change, kind: "event" as const })),
    ...diff.changedHolidaySets.map(change => ({ ...change, kind: "holidaySet" as const })),
  ];
  for (const id of [...new Set([...previous.keys(), ...next.keys()])].sort(compareId)) {
    const before = previous.get(id) ?? null;
    const after = next.get(id) ?? null;
    if (before && after && sameZone(before, after)) continue;
    changedInputs.push({ kind: "zone", id, before, after });
  }
  return { v: diff.v, baseTx: diff.baseTx, tx: diff.tx, changedInputs, recomputedDependents: [] };
}

function validateDiff(value: unknown): boolean {
  return fields(value, "v", "baseTx", "tx", "changedInputs", "recomputedDependents") &&
    value.v === 1 && tx(value.baseTx) && tx(value.tx) && Array.isArray(value.recomputedDependents) &&
    value.recomputedDependents.length === 0 && Array.isArray(value.changedInputs) &&
    value.changedInputs.every((change: unknown) => {
      if (!fields(change, "kind", "id", "before", "after") || typeof change.id !== "string") return false;
      const guard = change.kind === "calendar" ? calendar : change.kind === "event" ? event
        : change.kind === "holidaySet" ? holidaySet : change.kind === "zone" ? zone : null;
      return guard !== null && (change.before !== null || change.after !== null) &&
        [change.before, change.after].every(item => item === null || (guard(item) && item.id === change.id));
    });
}

export function createDurableCalendar(options: DurableCalendarOptions): ReturnType<typeof openDurableCalendar>;
export function createDurableCalendar(wasm: WasmSource, options: DurableKitOptions): ReturnType<typeof openDurableCalendar>;
export function createDurableCalendar(...args: [DurableCalendarOptions] | [WasmSource, DurableKitOptions]) {
  return args.length === 1 ? openDurableCalendar(args[0].wasm, args[0].store) : openDurableCalendar(...args);
}

function journalKit(kit: ReturnType<ResolveKit<Snapshot, Edit, MutationDiff | CalendarJournalDiff>>):
  ReturnType<ResolveKit<Snapshot, Edit, CalendarJournalDiff>> {
  return {
    validate: input => kit.validate(input),
    toRows: state => kit.toRows(state),
    fromRows: rows => kit.fromRows(rows),
    apply(input) {
      const { state, diff } = kit.apply(input);
      return { state, diff: journal(input.state, state, diff) };
    },
    transition(input) {
      const { state, diff } = kit.transition(input);
      return { state, diff: journal(input.state, state, diff) };
    },
  };
}

function openDurableCalendar(wasm: WasmSource, options: DurableKitOptions) {
  const kit = createCalendar({ wasm });
  const { resolveKit, ...store } = bindStore(options);
  const host = createDurableHost<Snapshot, Edit, CalendarJournalDiff, never>({
    ...store,
    ...(resolveKit && { resolveKit: digest => journalKit(resolveKit(digest)) }),
    build: options.build ?? "@mayotray/calendar@0.4.0",
    engine: "mayotray.calendar/1",
    tier: "core",
    kit: {
      ...journalKit(kit),
      init: kit.init,
      fork: kit.fork,
      validateDiff,
    },
  });

  type At<Q> = Q & { at?: Tx };
  const readAt = (at: Tx | undefined) => host.read(at === undefined ? {} : { at });
  return {
    ...host,
    info: kit.info,
    kit,
    brain: options.brain,
    storage: options.storage,
    snapshot: host.read,
    async expand({ at, ...query }: At<Interval>) {
      const { state } = await readAt(at);
      return kit.expand({ ...query, state });
    },
    async freeBusy({ at, ...query }: At<FreeBusyQuery>) {
      const { state } = await readAt(at);
      return kit.freeBusy({ ...query, state });
    },
    async findConflicts({ at, ...query }: At<ConflictQuery>) {
      const { state } = await readAt(at);
      return kit.findConflicts({ ...query, state });
    },
    async addBusinessDays({ at, ...query }: At<BusinessDaysQuery>) {
      const { state } = await readAt(at);
      return kit.addBusinessDays({ ...query, state });
    },
    async activeAt({ at, ...query }: At<ActiveAtQuery>) {
      return kit.activeAt({ ...query, state: (await readAt(at)).state });
    },
    async nextTransitions({ at, ...query }: At<NextTransitionsQuery>) {
      return kit.nextTransitions({ ...query, state: (await readAt(at)).state });
    },
    async solarTimes({ at, ...query }: At<SolarTimesQuery>) {
      return kit.solarTimes({ ...query, state: (await readAt(at)).state });
    },
    async trace({ at, ...query }: At<TraceQuery>) {
      return kit.trace({ ...query, state: (await readAt(at)).state });
    },
    async scheduleNextAfterCompletion({ at, ...query }: At<CompletionQuery>) {
      return kit.scheduleNextAfterCompletion({ ...query, state: (await readAt(at)).state });
    },
    async exportIcs({ at, ...query }: At<ExportIcsQuery> = {}) {
      return kit.exportIcs({ ...query, state: (await readAt(at)).state });
    },
    async importIcs({ at, ...query }: At<Omit<ImportIcsQuery, "ctx" | "zones">>) {
      const { state, revision } = await readAt(at);
      return { ...kit.importIcs({ ...query, ctx: state.ctx, zones: state.zones }), revision };
    },
    async proposeSlots({ at, ...query }: At<ProposeSlotsQuery>) {
      const { revision, state } = await readAt(at);
      return { ...kit.proposeSlots({ ...query, state }), revision };
    },
    async dryRunProposal({ at, edits, ctx, ...query }: At<DryRunQuery>) {
      const { revision, state } = await readAt(at);
      const branch = await host.branchAt(revision);
      const continuation = await branch.withEdits({ edits, ctx: ctx ?? state.ctx });
      const delta = kit.proposalDelta({ ...query, state, target: continuation.state });
      return { revision, continuation, delta };
    },
  };
}
