import { canonical, HostError, loadEngine, type Ctx, type Kit, type Tx } from "@mayotray/host";
import { cascade, check, diff, fields, id, integer, jobLimit, plan, snapshot, tx } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type {
  Cascade, Delay, Edit, Job, Mutation, MutationDiff, Outage, Resource, ScheduleInfo, SchedulePlan, Snapshot, WasmSource,
} from "./types.js";

export const scheduleWasmUrl = (() => {
  try { return new URL("./wasm/schedule.wasm", import.meta.url); } catch { return undefined; }
})();

const capabilities = ["apply", "fork", "init", "solve", "transition", "validate", "whatIfDelay", "whatIfOutage"] as const;
const simple = [
  "InvalidRequest", "UnsupportedVersion", "InvalidSnapshot", "EngineMismatch", "InvalidContext",
  "InvalidResource", "InvalidJob", "InvalidDependency", "Overflow",
] as const;
export type ScheduleErrorCode = typeof simple[number] | "Conflict" | "CycleDetected" | "InfeasiblePin" | "LimitExceeded";
export type ScheduleErrorDetails = {
  headTx?: Tx;
  path?: readonly string[];
  jobId?: string;
  reason?: string;
  observed?: number;
  limit?: number;
};

export class ScheduleError extends HostError {
  constructor(override readonly code: ScheduleErrorCode, override readonly details: ScheduleErrorDetails = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "ScheduleError";
  }
}

function refusal(code: string, details: Record<string, unknown>) {
  if (code === "Conflict") check(fields(details, ["headTx"]) && tx(details.headTx));
  else if (code === "CycleDetected") {
    check(fields(details, ["path"]) && Array.isArray(details.path) && details.path.length >= 2 &&
      details.path.length <= jobLimit + 1 && details.path.every(id) && details.path[0] === details.path.at(-1));
  } else if (code === "InfeasiblePin") {
    check(fields(details, ["jobId", "reason"]) && id(details.jobId) && typeof details.reason === "string");
  } else if (code === "LimitExceeded") {
    check(Object.keys(details).length === 0 || fields(details, ["reason", "observed", "limit"]) && typeof details.reason === "string" &&
      integer(details.limit, 0) && integer(details.observed, details.limit + 1));
  } else check(simple.some(name => name === code) && fields(details, []));
  return new ScheduleError(code as ScheduleErrorCode, details);
}

type State = { state: Snapshot };
type MutationInput = State & { ctx: Ctx; baseTx: Tx };
export type InitInput = { ctx: Ctx; jobs?: readonly Job[]; resources?: readonly Resource[]; names?: never[] };
export type ApplyInput = MutationInput & { edits: readonly Edit[] };
export type TransitionInput = MutationInput & { target: Snapshot };

export interface ScheduleClient extends Kit<Snapshot, Edit, MutationDiff, never> {
  info(): ScheduleInfo;
  init(input: InitInput): State;
  apply(input: ApplyInput): Mutation;
  transition(input: TransitionInput): Mutation;
  solve(input: State): SchedulePlan;
  whatIfDelay(input: State & Delay): Cascade;
  whatIfOutage(input: State & Outage): Cascade;
}

export function createSchedule({ wasm }: { wasm: WasmSource }): ScheduleClient {
  const engine = loadEngine(wasm, { kit: "mayotray.schedule" });
  const { info } = engine;
  check(capabilities.every(op => info.capabilities.includes(op)));

  function call(op: typeof capabilities[number], input: object): unknown {
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.hasOwn(input, "op") || Object.hasOwn(input, "v")) {
      throw new ScheduleError("InvalidRequest");
    }
    let reply;
    try {
      reply = engine.run(Object.defineProperties({ v: 1, op }, Object.getOwnPropertyDescriptors(input)));
    } catch (cause) {
      if (cause instanceof TypeError) throw new ScheduleError("InvalidRequest", {}, { cause });
      throw cause;
    }
    if (!reply.ok) throw refusal(reply.code, reply.details);
    return reply.value;
  }

  function mutate(op: "apply" | "transition", input: MutationInput): Mutation {
    const value = call(op, input);
    check(fields(value, ["state", "diff"]) && snapshot(value.state) && diff(value.diff) &&
      value.diff.baseTx === input.baseTx && input.state.tx === input.baseTx && value.state.tx === value.diff.tx &&
      canonical(value.state.ctx) === canonical(input.ctx));
    return { state: value.state, diff: value.diff };
  }

  function compare(op: "whatIfDelay" | "whatIfOutage", input: State) {
    const value = call(op, input);
    check(cascade(value) && value.movedJobs.length + value.newlyScheduled.length +
      value.newlyUnscheduled.length + value.unaffectedCount === input.state.jobs.length);
    const blockedPins = value.blockedPins ?? [];
    const conflicts = new Map(value.newlyUnscheduled.filter(u => u.reason === "PinnedConflict").map(u => [u.jobId, u.detail]));
    check(blockedPins.every(p => conflicts.get(p.jobId) === p.reason && conflicts.delete(p.jobId)) && conflicts.size === 0);
    return { ...value, blockedPins };
  }

  return {
    info: () => info,
    init(input) {
      if (input && Object.hasOwn(input, "names")) {
        if (!fields(input, ["ctx", "names"]) || !Array.isArray(input.names) || input.names.length !== 0) {
          throw new ScheduleError("InvalidRequest");
        }
        input = { ctx: input.ctx };
      }
      const value = call("init", input);
      check(fields(value, ["state"]) && snapshot(value.state) && value.state.tx === "0" &&
        canonical(value.state.ctx) === canonical(input.ctx) && value.state.jobs.length === (input.jobs?.length ?? 0) &&
        value.state.resources.length === (input.resources?.length ?? 0));
      return { state: value.state };
    },
    fork(input) {
      const value = call("fork", input);
      check(fields(value, ["state"]) && snapshot(value.state) &&
        canonical(value.state) === canonical({ ...input.state, tx: "0" }));
      return { state: value.state };
    },
    validate(input) {
      const value = call("validate", input);
      check(fields(value, ["tx"]) && tx(value.tx) && value.tx === input.state.tx);
      return { tx: value.tx };
    },
    apply: input => mutate("apply", input),
    transition: input => mutate("transition", input),
    solve(input) {
      const value = call("solve", input);
      check(plan(value) && value.assignments.length + value.unscheduled.length === input.state.jobs.length &&
        value.resourceUtilizationBps.length === input.state.resources.length);
      return value;
    },
    whatIfDelay: input => compare("whatIfDelay", input),
    whatIfOutage: input => compare("whatIfOutage", input),
    toRows,
    fromRows,
    validateDiff: (value, baseTx, tx) => diff(value) && value.baseTx === baseTx && value.tx === tx,
  };
}
