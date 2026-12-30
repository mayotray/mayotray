import { EngineError, HostError, loadEngine, type Ctx } from "@mayotray/host";
import { check, diff, fields, kitId, posting, schedule, snapshot } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type {
  Edit, Mutation, MutationInput, Revision, ScheduleInput, StateInput, Termination, WasmSource,
} from "./types.js";

export const allocationsWasmUrl = (() => {
  try { return new URL("./wasm/allocations.wasm", import.meta.url); } catch { return undefined; }
})();

const capabilities = ["apply", "fork", "getSchedule", "init", "toLedgerPostings", "validate"] as const;
const errors = [
  "InvalidRequest", "UnsupportedVersion", "EngineMismatch", "InvalidContext", "InvalidSnapshot", "Conflict",
  "LimitExceeded", "InvalidId", "InvalidCurrency", "DuplicateId", "UnknownSchedule", "UnknownPeriod", "InvalidPeriod",
  "InvalidPlan", "InvalidWeight", "InvalidRate", "InvalidPayment", "PostedPeriod", "PostingOrder", "Terminated",
  "CatchUpRequired", "Overflow", "AppendOnly",
] as const;
export type AllocationsErrorCode = typeof errors[number];
export class AllocationsError extends HostError {
  constructor(override readonly code: AllocationsErrorCode, details: Record<string, unknown> = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "AllocationsError";
  }
}

export function createAllocations({ wasm }: { wasm: WasmSource }) {
  const engine = loadEngine(wasm, { kit: kitId });
  check(capabilities.every(op => engine.info.capabilities.includes(op)));

  function call(op: typeof capabilities[number] | "transition", input: object): unknown {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.hasOwn(input, "v") || Object.hasOwn(input, "op")) throw new AllocationsError("InvalidRequest");
    let reply;
    try {
      reply = engine.run(Object.defineProperties({ v: 1, op }, Object.getOwnPropertyDescriptors(input)));
    } catch (cause) {
      if (cause instanceof EngineError) throw cause;
      throw new AllocationsError("InvalidRequest", {}, { cause });
    }
    if (!reply.ok) {
      check(errors.some(code => code === reply.code));
      throw new AllocationsError(reply.code as AllocationsErrorCode, reply.details);
    }
    return reply.value;
  }

  function genesis(op: "init" | "fork", input: { ctx: Ctx } | StateInput) {
    const result = call(op, input);
    check(fields(result, ["state"]) && snapshot(result.state) && result.state.tx === "0");
    return { state: result.state };
  }

  function apply(input: MutationInput & { edits: readonly Edit[] }): Mutation {
    const result = call("apply", input);
    check(fields(result, ["state", "diff"]) && snapshot(result.state) && diff(result.diff) &&
      input.baseTx === input.state.tx && result.diff.baseTx === input.baseTx &&
      result.diff.tx === result.state.tx && BigInt(result.state.tx) === BigInt(input.baseTx) + 1n);
    return { state: result.state, diff: result.diff };
  }

  function getSchedule(input: StateInput & { scheduleId: string }) {
    const result = call("getSchedule", input);
    check(schedule(result) && result.scheduleId === input.scheduleId);
    return result;
  }

  return {
    info: () => engine.info,
    toRows,
    fromRows,
    init: (input: { ctx: Ctx }) => genesis("init", input),
    validate(input: StateInput) {
      const result = call("validate", input);
      check(fields(result, ["tx"]) && result.tx === input.state.tx);
      return { tx: input.state.tx };
    },
    fork: (input: StateInput) => genesis("fork", input),
    apply,
    transition(input: MutationInput & { target: StateInput["state"] }): never {
      call("transition", input);
      throw new EngineError("EngineProtocol");
    },
    getSchedule,
    createSchedule({ state, baseTx, ctx, ...input }: MutationInput & ScheduleInput) {
      return apply({ state, baseTx, ctx, edits: [{ ...input, op: "createSchedule" }] });
    },
    markPosted({ state, baseTx, ctx, ...input }: MutationInput & { scheduleId: string; periodId: string }) {
      return apply({ state, baseTx, ctx, edits: [{ ...input, op: "markPosted" }] });
    },
    modifySchedule({ state, baseTx, ctx, ...input }: MutationInput & { scheduleId: string; effectiveMs?: string } & Omit<Revision, "postedCount">) {
      return apply({ state, baseTx, ctx, edits: [{ ...input, op: "modifySchedule" }] });
    },
    terminateEarly({ state, baseTx, ctx, ...input }: MutationInput & { scheduleId: string } & Omit<Termination, "posted">) {
      return apply({ state, baseTx, ctx, edits: [{ ...input, op: "terminateEarly" }] });
    },
    toLedgerPostings(input: StateInput & { scheduleId: string; periodId: string }) {
      const result = call("toLedgerPostings", input);
      check(Array.isArray(result) && result.length <= 3 && result.every(posting));
      return result;
    },
  };
}

export type AllocationsClient = ReturnType<typeof createAllocations>;
