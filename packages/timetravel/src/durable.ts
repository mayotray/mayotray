import { bindStore, canonical, createDurableHost, HostError, parseCanonical, resolveBuild } from "@mayotray/host";
import type { AuthorizationContext, BaseDiff, DurableHostOptions, Kit, TxMeta } from "@mayotray/host";
import { createTimeTravel, type Clock, type Origin, type Pending, type Request } from "./index.js";

type CalendarSample = { tzVersion: string; positionMs: string };
export type ClockRequest = Request & { calendarSample?: CalendarSample };
type Edit = Omit<ClockRequest, "requestId" | "expectedStep">;
type Result = { clock: Clock; crossed: Pending[] | null };
type Diff = BaseDiff & Result;
export type TimeTravelStore = Omit<DurableHostOptions<Clock, Edit, Diff, Origin>,
  "kit" | "engine" | "tier" | "build" | "requireBuild">;

function invalid(): never { throw new HostError("InvalidRequest"); }

function pending(event: Pending) {
  return event && Object.keys(event).length === 3 && typeof event.id === "string" && event.id.length > 0 &&
    event.id.isWellFormed() && Number.isSafeInteger(event.priority) && typeof event.atMs === "string" &&
    /^(0|-?[1-9][0-9]{0,18})$/.test(event.atMs) && BigInt.asIntN(64, BigInt(event.atMs)) === BigInt(event.atMs);
}

/** One clock step per Brain commit. No timers or deliveries run when a document opens. */
export function createDurableTimeTravel({ wasm, store }: {
  wasm: WebAssembly.Module | BufferSource; store: TimeTravelStore;
}) {
  const module = resolveBuild(wasm);
  const time = createTimeTravel({ wasm: module });
  function check(clock: Clock) {
    time.validate(clock);
    if (!/^(0|[1-9][0-9]*)$/.test(clock.step) || !/^(0|[1-9][0-9]*)$/.test(clock.segmentId)) invalid();
    return { tx: clock.step };
  }
  const kit: Kit<Clock, Edit, Diff, Origin> = {
    init({ names }) {
      if (names.length !== 1) invalid();
      return { state: time.create(names[0]!) };
    },
    validate: ({ state }) => check(state),
    editOp: ({ command }) => command.op,
    apply({ state, edits, baseTx }) {
      if (edits.length !== 1 || baseTx !== state.step) invalid();
      const { command, events, calendarSample } = edits[0]!;
      if (events !== undefined && (!Array.isArray(events) || !events.every(pending))) invalid();
      // Resolve calendar rules outside the commit. Record the sampled target so replay uses the same evidence.
      if ((command.op === "advanceCalendar") !== (calendarSample !== undefined)) invalid();
      const engine = calendarSample ? createTimeTravel({ wasm: module, calendar: {
        tzVersion: calendarSample.tzVersion, scheduleNextAfterCompletion: () => calendarSample.positionMs,
      } }) : time;
      const result = engine.transition(state, command, events);
      return { state: result.clock, diff: { v: 1, baseTx, tx: result.clock.step, ...result } };
    },
    transition() { throw new HostError("UseClockSeek"); },
    fork() { throw new HostError("DestinationRequired"); },
    forkTo({ state, target }) { return { state: time.fork(state, target) }; },
    toRows(state) { return [{ relation: "clock", key: "null", body: canonical(state) }]; },
    fromRows(rows) {
      if (rows.length !== 1 || rows[0]?.relation !== "clock" || rows[0].key !== "null") invalid();
      const clock = parseCanonical(rows[0].body) as Clock;
      check(clock);
      return clock;
    },
    countDiff: () => 1,
    receiptState: diff => diff.clock,
    validateDiff(value, _, tx) {
      const diff = value as Diff;
      if (Object.keys(diff).length !== 5 || !diff.clock || diff.clock.step !== tx ||
          !(diff.crossed === null || (Array.isArray(diff.crossed) && diff.crossed.every(pending)))) return false;
      check(diff.clock);
      return true;
    },
  };
  const host = createDurableHost({ ...bindStore(store), engine: "mayotray.timetravel/1", build: "@mayotray/timetravel@0.4.0",
    tier: "full", requireBuild: true, kit });
  return {
    ...host, kit, snapshot: host.read,
    create({ origin, ...request }: { origin: Origin; requestId: string; txMeta?: Partial<TxMeta> },
      attribution?: AuthorizationContext) {
      return host.create({ ...request, names: [origin] }, attribution);
    },
    async sample(at?: string) { return (await host.read(at === undefined ? {} : { at })).state; },
    async send({ requestId, expectedStep, ...edit }: ClockRequest, attribution?: AuthorizationContext): Promise<Result> {
      const receipt = await host.apply({ requestId, baseTx: expectedStep, edits: [edit] }, attribution);
      const { value } = parseCanonical(receipt) as { value: { changes: Diff } };
      const { clock, crossed } = value.changes;
      return { clock, crossed };
    },
  };
}
