import { canonical, HostError, loadEngine, type Ctx } from "@mayotray/host";
export { createDurableTimeTravel, type ClockRequest, type TimeTravelStore } from "./durable.js";

export const timetravelWasmUrl = (() => {
  try { return new URL("./wasm/mayotray_timetravel.wasm", import.meta.url); } catch { return undefined; }
})();
export type Rate = { numerator: string; denominator: string };
export type Advance = Rate & { positionMs: string; elapsedMs: string; remainder: string };
export type Origin = { clockId: string; runId: string; positionMs: string; timeZone: string; tzVersion: string };
export type Reference = Pick<Clock, "clockId" | "runId" | "segmentId" | "step">;
export type Clock = Origin & Rate & {
  segmentId: string; step: string; mode: "paused" | "running"; remainder: string; parent?: Reference;
};
export type Pending = { id: string; atMs: string; priority: number };
type Calendar = {
  tzVersion: string;
  scheduleNextAfterCompletion(input: {
    completedMs: string; days: number; zone: string; policy: "first" | "second" | "reject"; gap: "skip" | "shift";
  }): string;
};
export type Command =
  | { op: "advanceBy"; elapsedMs: string }
  | { op: "tick" | "pause"; elapsedMs: string }
  | { op: "advanceTo" | "seek"; positionMs: string }
  | { op: "play"; rate: Rate }
  | { op: "advanceCalendar"; days: number; fold?: "first" | "second" | "reject"; gap?: "skip" | "shift" }
  | { op: "nextEvent" };
export type Request = { requestId: string; expectedStep: string; command: Command; events?: Pending[] };

function requireClock(ok: unknown, code = "InvalidRequest"): asserts ok {
  if (!ok) throw new HostError(code);
}
function number(text: string) {
  requireClock(typeof text === "string" && /^-?(0|[1-9][0-9]{0,18})$/.test(text) && text !== "-0");
  return BigInt(text);
}
function reference({ clockId, runId, segmentId, step }: Clock): Reference {
  return { clockId, runId, segmentId, step };
}

/** Copy this sample into each participant's command, preserving its own seed. */
export function execution(clock: Clock, seed: string) {
  const ctx: Ctx = { clockMs: clock.positionMs, timeZone: clock.timeZone, tzVersion: clock.tzVersion, seed };
  return { ctx, txMeta: { inputTags: { ...reference(clock) } } };
}

function order(events: Pending[], now: bigint) {
  const ids = new Set<string>();
  for (const event of events) {
    requireClock(event.id && !ids.has(event.id) && Number.isSafeInteger(event.priority) && number(event.atMs) >= now);
    ids.add(event.id);
  }
  return events.toSorted((a, b) => Number(number(a.atMs) - number(b.atMs)) ||
    a.priority - b.priority || (a.id < b.id ? -1 : 1));
}

function gcd(a: bigint, b: bigint) {
  while (b) [a, b] = [b, a % b];
  return a;
}

// Preserve a fractional millisecond exactly when the denominator changes.
function changeRate(clock: Clock, rate: Rate) {
  const remainder = number(clock.remainder), old = number(clock.denominator);
  const numerator = number(rate.numerator), next = number(rate.denominator);
  requireClock(next > 0n && numerator > 0n);
  const carry = gcd(remainder, old), speed = gcd(numerator, next);
  const a = old / carry, b = next / speed;
  const shared = a / gcd(a, b) * b;
  clock.numerator = String(numerator / speed * (shared / b));
  clock.denominator = String(shared);
  clock.remainder = String(remainder / carry * (shared / a));
}

export function createTimeTravel({ wasm, calendar }: { wasm: WebAssembly.Module | BufferSource; calendar?: Calendar }) {
  const engine = loadEngine(wasm, { kit: "mayotray.timetravel" });
  function advance(input: Advance) {
    const result = engine.run({ ...input, op: "timetravel.advance", v: 1 });
    if (!result.ok) throw new HostError(result.code, result.details);
    return result.value as { positionMs: string; remainder: string };
  }
  function validate(clock: Clock) {
    requireClock([clock.clockId, clock.runId, clock.timeZone, clock.tzVersion].every(
      id => typeof id === "string" && id.length && id.isWellFormed()) &&
      number(clock.segmentId) >= 0n && number(clock.step) >= 0n &&
      (clock.mode === "paused" || clock.mode === "running"));
    const { positionMs, numerator, denominator, remainder } = clock;
    advance({ positionMs, numerator, denominator, remainder, elapsedMs: "0" });
  }
  function create(input: Origin): Clock {
    const clock: Clock = { ...input, step: "0", segmentId: "0", mode: "paused",
      numerator: "1", denominator: "1", remainder: "0" };
    validate(clock);
    return clock;
  }
  function fork(clock: Clock, runId: string): Clock {
    validate(clock);
    requireClock(typeof runId === "string" && runId && runId.isWellFormed() && runId !== clock.runId);
    return { ...clock, parent: reference(clock), runId, segmentId: "0", mode: "paused", step: "0" };
  }
  function transition(prior: Clock, command: Command, events?: Pending[]) {
    validate(prior);
    const clock = structuredClone(prior);
    const start = number(prior.positionMs);
    const queue = events && order(events, start);
    const running = clock.mode === "running";
    const { positionMs, numerator, denominator, remainder } = clock;
    if (command.op === "tick" || command.op === "pause") {
      requireClock(running, "Paused");
      Object.assign(clock, advance({ positionMs, numerator, denominator, remainder, elapsedMs: command.elapsedMs }));
      if (command.op === "pause") clock.mode = "paused";
    } else {
      requireClock(!running, "PauseRequired");
      switch (command.op) {
        case "play":
          changeRate(clock, command.rate);
          clock.mode = "running";
          break;
        case "advanceBy":
          clock.positionMs = advance({ positionMs, elapsedMs: command.elapsedMs,
            numerator: "1", denominator: "1", remainder: "0" }).positionMs;
          break;
        case "advanceTo":
        case "seek": {
          const target = number(command.positionMs);
          if (target === start && command.op === "advanceTo") break;
          if (target < start || (target === start && remainder !== "0")) {
            requireClock(command.op === "seek", "RewindRequiresSeek");
            clock.segmentId = String(number(clock.segmentId) + 1n);
          }
          clock.positionMs = command.positionMs;
          clock.remainder = "0";
          break;
        }
        case "advanceCalendar":
          requireClock(Number.isSafeInteger(command.days) && command.days > 0);
          requireClock(calendar && calendar.tzVersion === prior.tzVersion, "CalendarUnavailable");
          clock.positionMs = calendar.scheduleNextAfterCompletion({ completedMs: positionMs,
            zone: clock.timeZone, days: command.days, policy: command.fold ?? "reject", gap: command.gap ?? "skip" });
          requireClock(number(clock.positionMs) > start);
          break;
        case "nextEvent":
          requireClock(queue?.length, "NoPendingEvents");
          clock.positionMs = queue[0]!.atMs;
          if (clock.positionMs !== positionMs) clock.remainder = "0";
          break;
        default: throw new HostError("InvalidRequest");
      }
    }
    clock.step = String(number(clock.step) + 1n);
    validate(clock);
    const end = number(clock.positionMs);
    const advanced = end > start || (end === start &&
      number(clock.remainder) * number(denominator) > number(remainder) * number(clock.denominator));
    if (advanced && queue?.[0] && number(queue[0].atMs) === start) throw new HostError("EventsPending");
    return { clock, crossed: queue?.filter(event => number(event.atMs) <= end) ?? null };
  }

  /** In-memory session. Persist the clock and receipts together for cross-process delivery. */
  function driver(saved: Clock) {
    validate(saved);
    let current = structuredClone(saved);
    if (current.mode === "running") {
      current.mode = "paused";
      current.step = String(number(current.step) + 1n);
    }
    const receipts = new Map<string, { fingerprint: string; result: ReturnType<typeof transition> }>();
    return {
      sample: () => structuredClone(current),
      send(request: Request) {
        requireClock(request.requestId);
        const fingerprint = canonical(request);
        const prior = receipts.get(request.requestId);
        if (prior) {
          requireClock(prior.fingerprint === fingerprint, "RequestMismatch");
          return structuredClone(prior.result);
        }
        requireClock(request.expectedStep === current.step, "Conflict");
        const result = transition(current, request.command, structuredClone(request.events));
        receipts.set(request.requestId, { fingerprint, result });
        current = result.clock;
        return structuredClone(result);
      },
    };
  }
  function sampleCalendar(clock: Clock, command: Extract<Command, { op: "advanceCalendar" }>) {
    const { positionMs, tzVersion } = transition(clock, command).clock;
    return { positionMs, tzVersion };
  }
  return { advance, create, driver, transition, execution, fork, validate, sampleCalendar };
}

/** Limit same-instant cycles. The caller owns the queue and all side effects. */
export async function drain(clock: Clock, pending: () => Pending[], deliver: (event: Pending) => Promise<void>,
  limits = { passes: 32, events: 1000 }) {
  requireClock(Number.isSafeInteger(limits.passes) && Number.isSafeInteger(limits.events) &&
    limits.passes > 0 && limits.events > 0);
  const completed: string[] = [];
  for (let pass = 0; ; pass++) {
    const due = order(pending(), number(clock.positionMs)).filter(event => event.atMs === clock.positionMs);
    if (!due.length) return { completed, stalled: [] as string[] };
    if (pass >= limits.passes || completed.length + due.length > limits.events) {
      return { completed, stalled: due.map(event => event.id) };
    }
    for (const event of due) {
      await deliver(event);
      completed.push(event.id);
    }
  }
}

/** Retry a single logical step. Use the same key for each participant's durable receipt. */
export function delivery(clock: Clock, participants: ReadonlyMap<string, (key: string) => Promise<void>>) {
  const remaining = new Map(participants);
  const bytes = new TextEncoder().encode(canonical(reference(clock)));
  const requestId = crypto.subtle.digest("SHA-256", bytes).then(digest =>
    "step-" + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join(""));
  let busy = false;
  return async () => {
    requireClock(!busy, "Conflict");
    busy = true;
    try {
      for (const [id, submit] of remaining) {
        try { await submit(await requestId); remaining.delete(id); }
        catch { /* Keep failed participants pending for the next attempt. */ }
      }
      return { complete: remaining.size === 0, pending: [...remaining.keys()] };
    } finally { busy = false; }
  };
}
