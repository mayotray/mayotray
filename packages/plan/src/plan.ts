import { canonical, EngineError, HostError, loadEngine } from "@mayotray/host";
import type { Ctx, Row, Tx } from "@mayotray/host";
import { comparison, diff, edges, fields, id, schedule, snapshot, tx } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type {
  CalendarInput, Comparison, DrivingEdge, Edit, Mutation, PlanInfo, Schedule, Snapshot, WasmSource,
} from "./types.js";

export const planWasmUrl = (() => {
  try { return new URL("./wasm/plan.wasm", import.meta.url); } catch { return undefined; }
})();

const operations = ["apply", "compare", "fork", "init", "schedule", "transition", "validate"] as const;
const simpleRefusals = [
  "InvalidRequest", "UnsupportedVersion", "EngineMismatch", "InvalidSnapshot", "InvalidContext", "InvalidCalendar",
  "InvalidZone", "InvalidDate", "InvalidTask", "InvalidResource", "InvalidDependency", "LimitExceeded",
] as const;
export type PlanErrorCode = typeof simpleRefusals[number] | "Conflict" | "CycleDetected" | "InfeasibleConstraint";
export type PlanErrorDetails = {
  readonly headTx?: Tx;
  readonly task?: string;
  readonly witness?: readonly string[];
};

export class PlanError extends HostError {
  constructor(override readonly code: PlanErrorCode, override readonly details: PlanErrorDetails = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "PlanError";
  }
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new EngineError("EngineProtocol");
}

function refusal(code: string, details: Record<string, unknown>): PlanError {
  if (code === "Conflict") {
    check(fields(details, ["headTx"]) && tx(details.headTx));
    return new PlanError(code, { headTx: details.headTx });
  }
  if (code === "InfeasibleConstraint") {
    check(fields(details, ["task"]) && id(details.task));
    return new PlanError(code, { task: details.task });
  }
  if (code === "CycleDetected") {
    check(fields(details, ["witness"]) && Array.isArray(details.witness) && details.witness.length >= 2 &&
      details.witness.length <= 1025 && details.witness.every(id) && details.witness[0] === details.witness.at(-1));
    return new PlanError(code, { witness: details.witness });
  }
  const simple = simpleRefusals.find(candidate => candidate === code);
  check(simple !== undefined && fields(details, []));
  return new PlanError(simple);
}

type StateInput = { state: Snapshot };
type MutationInput = StateInput & { baseTx: Tx; ctx: Ctx };
export type InitInput = { ctx: Ctx; calendar: CalendarInput };
export type ApplyInput = MutationInput & { edits: readonly Edit[] };
export type TransitionInput = MutationInput & { target: Snapshot };
export type CompareInput = StateInput & { baseline: Snapshot };

export interface PlanClient {
  info(): PlanInfo;
  init(input: InitInput): { state: Snapshot };
  validate(input: StateInput): { tx: Tx };
  apply(input: ApplyInput): Mutation;
  transition(input: TransitionInput): Mutation;
  fork(input: StateInput): { state: Snapshot };
  schedule(input: StateInput): Schedule;
  drivingEdges(input: StateInput): DrivingEdge[];
  compare(input: CompareInput): Comparison;
  toRows(state: Snapshot): Row[];
  fromRows(rows: readonly Row[]): Snapshot;
}

export function createPlan({ wasm }: { wasm: WasmSource }): PlanClient {
  const engine = loadEngine(wasm, { kit: "mayotray.plan" });
  const { info } = engine;
  check(operations.every(op => info.capabilities.includes(op)));

  function call(op: typeof operations[number], input: object, driversOnly = false): unknown {
    let reply;
    try {
      if (input === null || typeof input !== "object" || Array.isArray(input) ||
          Object.hasOwn(input, "v") || Object.hasOwn(input, "op") || Object.hasOwn(input, "driversOnly")) {
        throw new PlanError("InvalidRequest");
      }
      const request = driversOnly ? { v: 1, op, driversOnly } : { v: 1, op };
      reply = engine.run(Object.defineProperties(request, Object.getOwnPropertyDescriptors(input)));
    } catch (cause) {
      if (cause instanceof EngineError || cause instanceof PlanError) throw cause;
      if (cause instanceof TypeError) throw new PlanError("InvalidRequest", {}, { cause });
      throw cause;
    }
    if (!reply.ok) throw refusal(reply.code, reply.details);
    return reply.value;
  }

  function genesis(op: "init" | "fork", input: InitInput | StateInput) {
    const value = call(op, input);
    check(fields(value, ["state"]) && snapshot(value.state) && value.state.tx === "0" &&
      canonical(value.state.ctx) === canonical("state" in input ? input.state.ctx : input.ctx));
    return { state: value.state };
  }

  function mutate(op: "apply" | "transition", input: ApplyInput | TransitionInput): Mutation {
    const value = call(op, input);
    check(fields(value, ["state", "diff"]) && snapshot(value.state) && diff(value.diff) &&
      input.baseTx === input.state.tx && value.diff.baseTx === input.baseTx && value.diff.tx === value.state.tx &&
      BigInt(value.state.tx) === BigInt(input.baseTx) + 1n && canonical(value.state.ctx) === canonical(input.ctx));
    return { state: value.state, diff: value.diff };
  }

  return {
    info: () => info as PlanInfo,
    init: input => genesis("init", input),
    validate(input) {
      const value = call("validate", input);
      check(fields(value, ["tx"]) && tx(value.tx) && value.tx === input.state.tx);
      return { tx: value.tx };
    },
    apply: input => mutate("apply", input),
    transition: input => mutate("transition", input),
    fork: input => genesis("fork", input),
    schedule(input) {
      const value = call("schedule", input);
      check(schedule(value));
      return value;
    },
    drivingEdges(input) {
      const value = call("schedule", input, true);
      check(edges(value));
      return value;
    },
    compare(input) {
      const value = call("compare", input);
      check(comparison(value));
      return value;
    },
    toRows,
    fromRows,
  };
}
