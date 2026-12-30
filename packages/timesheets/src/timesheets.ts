import { canonical, EngineError, HostError, loadEngine, type Ctx, type Tx } from "@mayotray/host";
import { check, costs, diff, fields, id, int, snapshot, summary, tx } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type { Edit, Entry, LaborPolicy, Mutation, MutationInput, Period, Snapshot, State, WasmSource } from "./types.js";

export const timesheetsWasmUrl = (() => {
  try { return new URL("./wasm/timesheets.wasm", import.meta.url); } catch { return undefined; }
})();

const capabilities = ["apply", "fork", "init", "jobCostSummary", "summarizePeriod", "validate"] as const;
const simple = [
  "InvalidRequest", "UnsupportedVersion", "InvalidSnapshot", "EngineMismatch", "InvalidContext", "InvalidPolicy",
  "InvalidEntry", "InvalidPeriod", "InvalidAudit", "DuplicateId", "UnknownEntry", "AlreadyApproved", "ApprovalRequired",
  "PeriodLocked", "InvalidGrant", "InvalidRollover", "InsufficientPto", "Overflow", "AppendOnly",
] as const;
export type TimesheetsErrorCode = typeof simple[number] | "Overlap" | "Conflict" | "LimitExceeded";
export type TimesheetsErrorDetails = {
  entryId?: string;
  otherId?: string;
  workerId?: string;
  headTx?: Tx;
  reason?: string;
  observed?: number;
  limit?: number;
};
export class TimesheetsError extends HostError {
  constructor(override readonly code: TimesheetsErrorCode, override readonly details: TimesheetsErrorDetails = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "TimesheetsError";
  }
}

function refusal(code: string, details: Record<string, unknown>) {
  if (code === "Conflict") check(fields(details, ["headTx"]) && tx(details.headTx));
  else if (code === "Overlap") {
    check(fields(details, ["entryId", "otherId", "workerId"]) && id(details.entryId) && id(details.otherId) && id(details.workerId));
  } else if (code === "LimitExceeded") {
    check(fields(details, ["reason", "observed", "limit"]) && typeof details.reason === "string" &&
      int(details.limit) && int(details.observed, details.limit + 1));
  } else check(simple.some(name => name === code) && fields(details, []));
  return new TimesheetsError(code as TimesheetsErrorCode, details);
}

export function createTimesheets({ wasm }: { wasm: WasmSource }) {
  const engine = loadEngine(wasm, { kit: "mayotray.timesheets" });
  check(capabilities.every(op => engine.info.capabilities.includes(op)));

  function call(op: typeof capabilities[number] | "transition", input: object): unknown {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.hasOwn(input, "v") || Object.hasOwn(input, "op")) throw new TimesheetsError("InvalidRequest");
    let reply;
    try {
      reply = engine.run(Object.defineProperties({ v: 1, op }, Object.getOwnPropertyDescriptors(input)));
    } catch (cause) {
      if (cause instanceof TypeError) throw new TimesheetsError("InvalidRequest", {}, { cause });
      throw cause;
    }
    if (!reply.ok) throw refusal(reply.code, reply.details);
    return reply.value;
  }

  function apply(input: MutationInput & { edits: readonly Edit[] }): Mutation {
    const result = call("apply", input);
    check(fields(result, ["state", "diff"]) && snapshot(result.state) && diff(result.diff) &&
      input.baseTx === input.state.tx && result.diff.baseTx === input.baseTx && result.diff.tx === result.state.tx &&
      result.state.events.length === input.state.events.length + input.edits.length &&
      canonical(result.state.policy) === canonical(input.state.policy));
    return { state: result.state, diff: result.diff };
  }

  return {
    info: () => engine.info,
    toRows,
    fromRows,
    init(input: { ctx: Ctx; policy?: LaborPolicy }): State {
      const result = call("init", input);
      check(fields(result, ["state"]) && snapshot(result.state) && result.state.tx === "0" &&
        result.state.events.length === 0 && canonical(result.state.policy) === canonical(input.policy ?? { weekStartDay: 0 }));
      return { state: result.state };
    },
    fork(input: State): State {
      const result = call("fork", input);
      check(fields(result, ["state"]) && snapshot(result.state) && canonical(result.state) === canonical({ ...input.state, tx: "0" }));
      return { state: result.state };
    },
    validate(input: State) {
      const result = call("validate", input);
      check(fields(result, ["tx"]) && result.tx === input.state.tx);
      return { tx: input.state.tx };
    },
    validateDiff: (value: unknown, base: Tx, next: Tx) => diff(value) && value.baseTx === base && value.tx === next,
    transition(input: MutationInput & { target: Snapshot }): never {
      call("transition", input);
      throw new EngineError("EngineProtocol");
    },
    apply,
    recordEntry({ entry, ...input }: MutationInput & { entry: Entry }) {
      return apply({ ...input, edits: [{ op: "recordEntry", entry }] });
    },
    amendEntry({ actor, entry, reason, ...input }: MutationInput & { actor: string; entry: Entry; reason: string }) {
      return apply({ ...input, edits: [{ op: "amendEntry", actor, entry, reason }] });
    },
    voidEntry({ actor, entryId, reason, ...input }: MutationInput & { actor: string; entryId: string; reason: string }) {
      return apply({ ...input, edits: [{ op: "voidEntry", actor, entryId, reason }] });
    },
    approveEntry({ actor, entryId, ...input }: MutationInput & { actor: string; entryId: string }) {
      return apply({ ...input, edits: [{ op: "approveEntry", actor, entryId }] });
    },
    approveEntries({ actor, entryIds, ...input }: MutationInput & { actor: string; entryIds: readonly string[] }) {
      return apply({ ...input, edits: [{ op: "approveEntries", actor, entryIds }] });
    },
    lockPeriod({ actor, throughDay, ...input }: MutationInput & { actor: string; throughDay: number }) {
      return apply({ ...input, edits: [{ op: "lockPeriod", actor, throughDay }] });
    },
    summarizePeriod(input: State & { period?: Period }) {
      const result = call("summarizePeriod", input);
      check(summary(result));
      return result;
    },
    jobCostSummary(input: State & { period?: Period }) {
      const result = call("jobCostSummary", input);
      check(costs(result));
      return result;
    },
  };
}

export type TimesheetsClient = ReturnType<typeof createTimesheets>;
