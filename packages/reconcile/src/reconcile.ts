import { EngineError, HostError, loadEngine, type Ctx } from "@mayotray/host";
import { certificate, check, diff, fields, kitId, matches, posting, snapshot } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type {
  ClearingGroup, Edit, Item, Mutation, MutationInput, Period, Rule, StateInput, WasmSource,
} from "./types.js";

export const reconcileWasmUrl = (() => {
  try { return new URL("./wasm/reconcile.wasm", import.meta.url); } catch { return undefined; }
})();

const capabilities = ["apply", "certificate", "fork", "init", "proposeMatches", "toLedgerPostings", "validate"] as const;
const errors = [
  "InvalidRequest", "UnsupportedVersion", "EngineMismatch", "InvalidContext", "InvalidSnapshot", "Conflict",
  "LimitExceeded", "InvalidItem", "DuplicateId", "UnknownItem", "WrongSide", "CurrencyMismatch", "InvalidAllocation",
  "OverAllocated", "InvalidVariance", "UnbalancedClearing", "InvalidRule", "UnknownClearing", "AlreadyReversed",
  "UnbalancedPeriod", "PeriodClosed", "CrossPeriod", "Overflow", "AppendOnly",
] as const;
export type ReconcileErrorCode = typeof errors[number];
export class ReconcileError extends HostError {
  constructor(override readonly code: ReconcileErrorCode, details: Record<string, unknown> = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "ReconcileError";
  }
}

export function createReconcile({ wasm }: { wasm: WasmSource }) {
  const engine = loadEngine(wasm, { kit: kitId });
  check(capabilities.every(op => engine.info.capabilities.includes(op)));

  function call(op: typeof capabilities[number] | "transition", input: object): unknown {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.hasOwn(input, "v") || Object.hasOwn(input, "op")) throw new ReconcileError("InvalidRequest");
    let reply;
    try {
      reply = engine.run(Object.defineProperties({ v: 1, op }, Object.getOwnPropertyDescriptors(input)));
    } catch (cause) {
      if (cause instanceof EngineError) throw cause;
      throw new ReconcileError("InvalidRequest", {}, { cause });
    }
    if (!reply.ok) {
      check(errors.some(code => code === reply.code));
      throw new ReconcileError(reply.code as ReconcileErrorCode, reply.details);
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

  function readCertificate(input: StateInput & { period: Period }) {
    const result = call("certificate", input);
    check(certificate(result));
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
    addItems({ items, ...input }: MutationInput & { items: readonly Item[] }) {
      return apply({ ...input, edits: [{ op: "addItems", items }] });
    },
    clear({ group, ...input }: MutationInput & { group: ClearingGroup }) {
      return apply({ ...input, edits: [{ op: "clear", group }] });
    },
    unmatch({ clearingId, ...input }: MutationInput & { clearingId: string }) {
      return apply({ ...input, edits: [{ op: "unmatch", clearingId }] });
    },
    proposeMatches(input: StateInput & { rules: readonly Rule[] }) {
      const result = call("proposeMatches", input);
      check(matches(result));
      return result;
    },
    autoMatch({ rules, ...input }: MutationInput & { rules: readonly Rule[] }) {
      const result = apply({ ...input, edits: [{ op: "autoMatch", rules }] });
      return { ...result, exceptions: result.diff.exceptions };
    },
    certificate: readCertificate,
    closePeriod({ state, baseTx, ctx, leaveOpen = false, ...period }: MutationInput & Period & { leaveOpen?: boolean }) {
      if (typeof leaveOpen !== "boolean") throw new ReconcileError("InvalidRequest");
      if (leaveOpen) {
        if (baseTx !== state.tx) throw new ReconcileError("Conflict", { headTx: state.tx });
        return { closed: false as const, state, certificate: readCertificate({ state, period }) };
      }
      const result = apply({ state, baseTx, ctx, edits: [{ op: "closePeriod", period }] });
      const event = result.state.events.at(-1);
      check(event?.action === "closePeriod");
      return { closed: true as const, ...result, certificate: event.certificate };
    },
    toLedgerPostings(input: StateInput) {
      const result = call("toLedgerPostings", input);
      check(Array.isArray(result) && result.every(posting));
      return result;
    },
  };
}

export type ReconcileClient = ReturnType<typeof createReconcile>;
