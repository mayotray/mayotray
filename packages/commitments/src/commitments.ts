import { EngineError, HostError, loadEngine, type Ctx } from "@mayotray/host";
import { check, diff, exposure, fields, kitId, movement, positions, standing, snapshot } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type { PositionsQuery, Edit, MovementQuery, Mutation, MutationInput, StandingQuery, Snapshot, StateInput, WasmSource } from "./types.js";

export const commitmentsWasmUrl = (() => {
  try { return new URL("./wasm/commitments.wasm", import.meta.url); } catch { return undefined; }
})();

const capabilities = ["apply", "exposure", "fork", "init", "positions", "standing", "toLedgerMovements", "validate"] as const;
const refusals = [
  "InvalidRequest", "InvalidContext", "UnsupportedVersion", "EngineMismatch", "Conflict",
  "LimitExceeded", "Overflow", "DuplicateId", "NotFound", "TermsImmutable",
  "Expired", "BelowCommitted", "ExceedsOffer", "ExceedsCeiling", "ExceedsPending",
  "ExceedsOpen", "ExceedsReferenced", "BadRouting", "MixedSign", "InvalidHold",
  "ExceedsUnheld", "ExceedsHeld", "InvalidQuantity", "InvalidPrice", "InvalidTolerance",
  "CurrencyMismatch", "BadReference", "AppendOnly",
] as const;
export type CommitmentsErrorCode = typeof refusals[number];
export class CommitmentsError extends HostError {
  constructor(override readonly code: CommitmentsErrorCode, details: Record<string, unknown> = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "CommitmentsError";
  }
}

export type CommitmentsOptions = { wasm: WasmSource };
export type ApplyInput = MutationInput & { edits: readonly Edit[] };

export function createCommitments({ wasm }: CommitmentsOptions) {
  const engine = loadEngine(wasm, { kit: kitId });
  check(engine.info.schema === 1 && capabilities.every(op => engine.info.capabilities.includes(op)));
  function call(op: typeof capabilities[number] | "transition", input: object) {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.hasOwn(input, "v") || Object.hasOwn(input, "op")) throw new CommitmentsError("InvalidRequest");
    let reply;
    try {
      reply = engine.run(Object.defineProperties({ v: 1, op }, Object.getOwnPropertyDescriptors(input)));
    } catch (cause) {
      if (cause instanceof EngineError) throw cause;
      throw new CommitmentsError("InvalidRequest", {}, { cause });
    }
    if (!reply.ok) {
      const code = refusals.find(c => c === reply.code);
      check(code);
      throw new CommitmentsError(code, reply.details);
    }
    return reply.value;
  }
  function genesis(op: "init" | "fork", input: { ctx: Ctx } | StateInput) {
    const result = call(op, input);
    check(fields(result, "state") && snapshot(result.state) && result.state.tx === "0");
    return { state: result.state };
  }
  function apply(input: ApplyInput): Mutation {
    const result = call("apply", input);
    check(fields(result, "state", "diff") && snapshot(result.state) && diff(result.diff) &&
      result.diff.baseTx === input.baseTx && input.baseTx === input.state.tx &&
      result.diff.tx === result.state.tx && BigInt(result.state.tx) === BigInt(input.baseTx) + 1n);
    return { state: result.state, diff: result.diff };
  }
  return {
    info: () => engine.info,
    fromRows, toRows, apply, preview: apply,
    init: (input: { ctx: Ctx }) => genesis("init", input),
    fork: (input: StateInput) => genesis("fork", input),
    validate(input: StateInput) {
      const result = call("validate", input);
      check(fields(result, "tx") && result.tx === input.state.tx);
      return { tx: input.state.tx };
    },
    transition(input: MutationInput & { target: Snapshot }): never {
      call("transition", input);
      throw new EngineError("EngineProtocol");
    },
    positions(input: StateInput & PositionsQuery) {
      const value = call("positions", input);
      check(positions(value) && value.agreementId === input.agreementId);
      return value;
    },
    standing(input: StateInput & StandingQuery) {
      const value = call("standing", input);
      check(standing(value) && value.claimId === input.claimId);
      return value;
    },
    exposure(input: StateInput) {
      const value = call("exposure", input);
      check(exposure(value));
      return value;
    },
    toLedgerMovements(input: StateInput & MovementQuery) {
      const value = call("toLedgerMovements", input);
      check(movement(value) && value.every(row => row.eventIndex === input.eventIndex));
      return value;
    },
  };
}
export type CommitmentsClient = ReturnType<typeof createCommitments>;
