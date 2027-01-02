import { canonical, EngineError, HostError, loadEngine } from "@mayotray/host";
import type { Ctx, EngineInfo, Kit } from "@mayotray/host";
import {
  availability, civilDate, conflicts, fields, icsImportLoss, instanceTrace, milliseconds, mutationDiff,
  occurrences, snapshot, solarTime, tx,
} from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import { activeAtResult, nextTransitionsResult } from "./state.js";
import type { ActiveAtQuery, ActiveAtResult, NextTransitionsQuery, NextTransitionsResult } from "./state.js";
import { proposalDelta, proposeSlotsResult } from "./proposals.js";
import type { ProposalDelta, ProposalDeltaQuery, ProposeSlotsQuery, ProposeSlotsResult } from "./proposals.js";
import type {
  Availability, BusinessDaysQuery, CivilDate, CompletionQuery, ConflictQuery, Edit, EventConflict,
  ExportIcsQuery, FreeBusyQuery, IcsImportResult, IcsSkippedRdate, ImportIcsQuery, InstanceTrace, Interval, MutationDiff, Occurrence, Snapshot,
  SolarTime, SolarTimesQuery, TraceQuery, Tx, WasmSource,
} from "./types.js";

export const calendarWasmUrl = (() => {
  try { return new URL("./wasm/calendar.wasm", import.meta.url); } catch { return undefined; }
})();

export type CalendarInfo = EngineInfo & { kit: "mayotray.calendar"; schema: 1 };
type ReadInput<Q> = Q & { state: Snapshot };
type IcsTextReport = { text: string; losses: IcsSkippedRdate[] };
export type DryRunQuery = ProposalDeltaQuery & { edits: Edit[]; ctx?: Ctx };

export interface CalendarKit extends Kit<Snapshot, Edit, MutationDiff, never> {
  info(): CalendarInfo;
  init(input: { ctx: Ctx; names?: never[] }): { state: Snapshot };
  expand(input: ReadInput<Interval>): Occurrence[];
  freeBusy(input: ReadInput<FreeBusyQuery>): Availability;
  findConflicts(input: ReadInput<ConflictQuery>): EventConflict[];
  addBusinessDays(input: ReadInput<BusinessDaysQuery>): CivilDate;
  solarTimes(input: ReadInput<SolarTimesQuery>): SolarTime[];
  trace(input: ReadInput<TraceQuery>): InstanceTrace;
  scheduleNextAfterCompletion(input: ReadInput<CompletionQuery>): string;
  exportIcs(input: ReadInput<ExportIcsQuery> & { reportSkippedRdates: true }): IcsTextReport;
  exportIcs(input: ReadInput<ExportIcsQuery>): string;
  importIcs(input: ImportIcsQuery): IcsImportResult;
  activeAt(input: ReadInput<ActiveAtQuery>): ActiveAtResult;
  nextTransitions(input: ReadInput<NextTransitionsQuery>): NextTransitionsResult;
  proposeSlots(input: ReadInput<ProposeSlotsQuery>): ProposeSlotsResult;
  proposalDelta(input: ReadInput<ProposalDeltaQuery> & { target: Snapshot }): ProposalDelta;
  dryRunProposal(input: ReadInput<DryRunQuery>): { state: Snapshot; diff: MutationDiff; delta: ProposalDelta };
}

const simpleRefusals = [
  "InvalidRequest", "UnsupportedVersion", "EngineMismatch", "InvalidSnapshot", "InvalidContext",
  "InvalidDate", "InvalidZone", "InvalidRule", "InvalidEvent", "InvalidSchedule", "AmbiguousLocalTime",
  "NonexistentLocalTime", "LimitExceeded",
] as const;

export type CalendarErrorCode = typeof simpleRefusals[number] | "InvalidEdit" | "Conflict" | "InvalidIcs";

export class CalendarError extends HostError {
  declare readonly code: CalendarErrorCode;
  declare readonly details: Readonly<Record<string, unknown>>;

  constructor(code: CalendarErrorCode, details: Readonly<Record<string, unknown>> = {}) {
    super(code, details);
    this.name = "CalendarError";
  }
}

function check(value: unknown): asserts value {
  if (!value) throw new EngineError("EngineProtocol");
}

function icsText(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("BEGIN:VCALENDAR\r\n") && value.endsWith("END:VCALENDAR\r\n");
}

function icsSkippedRdate(value: unknown): value is IcsSkippedRdate {
  return fields(value, "code", "detail", "location") && value.code === "NonexistentRdate" &&
    typeof value.detail === "string" && value.detail.length > 0 &&
    typeof value.location === "string" && /^\/events\/(0|[1-9][0-9]*)\/rdates\/(0|[1-9][0-9]*)$/.test(value.location);
}

function refusal(code: string, details: Record<string, unknown>): CalendarError {
  if (code === "Conflict") check(fields(details, "headTx") && tx(details.headTx));
  else if (code === "InvalidIcs") check(fields(details, "loss") && icsImportLoss(details.loss));
  else if (code === "InvalidEdit") {
    check(fields(details, "editIndex", "reason") && typeof details.editIndex === "number" &&
      Number.isInteger(details.editIndex) && details.editIndex >= 0 && details.editIndex < 4096 &&
      typeof details.reason === "string");
  } else {
    check(simpleRefusals.some(candidate => candidate === code) && fields(details));
  }
  return new CalendarError(code as CalendarErrorCode, details);
}

const capabilities = ["addBusinessDays", "apply", "expand", "findConflicts", "fork", "freeBusy", "init", "transition", "validate"];

export function createCalendar(options: { wasm: WasmSource }): CalendarKit;
export function createCalendar(wasm: WasmSource): CalendarKit;
export function createCalendar(source: WasmSource | { wasm: WasmSource }): CalendarKit {
  const wasm = "wasm" in source ? source.wasm : source;
  const engine = loadEngine(wasm, { kit: "mayotray.calendar" });
  const info = engine.info;
  check(capabilities.every(op => info.capabilities.includes(op)));

  function call(op: string, input: object): unknown {
    if (input === null || typeof input !== "object" || Array.isArray(input) ||
      Object.hasOwn(input, "v") || Object.hasOwn(input, "op")) throw new CalendarError("InvalidRequest");
    let reply;
    try {
      reply = engine.run(Object.defineProperties({ v: 1, op }, Object.getOwnPropertyDescriptors(input)));
    } catch (error) {
      if (error instanceof TypeError) throw new CalendarError("InvalidRequest");
      throw error;
    }
    if (!reply.ok) throw refusal(reply.code, reply.details);
    return reply.value;
  }

  function genesis(op: "init" | "fork", input: object, ctx: Ctx) {
    const value = call(op, input);
    check(fields(value, "state") && snapshot(value.state) && value.state.tx === "0" &&
      canonical(value.state.ctx) === canonical(ctx));
    return { state: value.state };
  }

  function mutate(op: "apply" | "transition", input: { state: Snapshot; baseTx: Tx; ctx: Ctx; edits?: Edit[]; target?: Snapshot }) {
    const value = call(op, input);
    check(fields(value, "state", "diff") && snapshot(value.state) && mutationDiff(value.diff) &&
      value.diff.baseTx === input.baseTx && value.diff.baseTx === input.state.tx &&
      value.diff.tx === value.state.tx && BigInt(value.state.tx) === BigInt(input.baseTx) + 1n &&
      canonical(value.state.ctx) === canonical(input.ctx));
    return { state: value.state, diff: value.diff };
  }

  function delta({ state, target, ...query }: ReadInput<ProposalDeltaQuery> & { target: Snapshot }) {
    const value = call("proposalDelta", { state, target, query });
    check(proposalDelta(value));
    return value;
  }

  function exportIcs(input: ReadInput<ExportIcsQuery> & { reportSkippedRdates: true }): IcsTextReport;
  function exportIcs(input: ReadInput<ExportIcsQuery>): string;
  function exportIcs(input: ReadInput<ExportIcsQuery> & { reportSkippedRdates?: true }): string | IcsTextReport {
    const value = call("exportIcs", { window: null, ...input });
    if (input.reportSkippedRdates === true) {
      check(fields(value, "text", "losses") && icsText(value.text) &&
        Array.isArray(value.losses) && value.losses.length <= 8192 && value.losses.every(icsSkippedRdate));
      return { text: value.text, losses: value.losses };
    }
    check(icsText(value));
    return value;
  }

  return {
    info: () => info as CalendarInfo,
    init({ ctx, names }) {
      if (names !== undefined && (!Array.isArray(names) || names.length !== 0)) throw new CalendarError("InvalidRequest");
      return genesis("init", { ctx }, ctx);
    },
    validate(input) {
      const value = call("validate", input);
      check(fields(value, "tx") && tx(value.tx) && value.tx === input.state.tx);
      return { tx: value.tx };
    },
    apply: input => mutate("apply", input),
    transition: input => mutate("transition", input),
    fork: input => genesis("fork", input, input.state.ctx),
    expand(input) {
      const value = call("expand", input);
      check(occurrences(value));
      return value;
    },
    freeBusy(input) {
      const value = call("freeBusy", input);
      check(availability(value));
      return value;
    },
    findConflicts(input) {
      const value = call("findConflicts", input);
      check(conflicts(value));
      return value;
    },
    addBusinessDays(input) {
      const value = call("addBusinessDays", input);
      check(civilDate(value));
      return value;
    },
    solarTimes({ state, lat, lon, ...query }) {
      const value = call("solarTimes", { state, query: { ...query, lat: String(lat), lon: String(lon) } });
      check(Array.isArray(value) && value.every(solarTime));
      return value;
    },
    trace(input) {
      const value = call("trace", input);
      check(instanceTrace(value));
      return value;
    },
    scheduleNextAfterCompletion({ state, ...query }) {
      const value = call("scheduleNextAfterCompletion", { state, query });
      check(milliseconds(value));
      return value;
    },
    exportIcs,
    importIcs(input) {
      const value = call("importIcs", input);
      check(fields(value, "snapshot", "losses") && snapshot(value.snapshot) && value.snapshot.tx === "0" &&
        canonical(value.snapshot.ctx) === canonical(input.ctx) && Array.isArray(value.losses) &&
        value.losses.length <= 8192 && (input.partial === true || value.losses.length === 0) &&
        value.losses.every(icsImportLoss));
      return { snapshot: value.snapshot, losses: value.losses };
    },
    activeAt({ state, sources = [], ...query }) {
      const value = call("activeAt", { state, sources, query });
      check(activeAtResult(value));
      return value;
    },
    nextTransitions({ state, sources = [], ...query }) {
      const value = call("nextTransitions", { state, sources, query });
      check(nextTransitionsResult(value));
      return value;
    },
    proposeSlots({ state, ...query }) {
      const value = call("proposeSlots", { state, query });
      check(proposeSlotsResult(value));
      return value;
    },
    proposalDelta: delta,
    dryRunProposal({ state, edits, ctx = state.ctx, ...query }) {
      const fork = genesis("fork", { state }, state.ctx);
      const applied = mutate("apply", { ...fork, baseTx: fork.state.tx, ctx, edits });
      return { ...applied, delta: delta({ ...query, state, target: applied.state }) };
    },
    toRows,
    fromRows,
  };
}
