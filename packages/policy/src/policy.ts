import { HostError, loadEngine } from "@mayotray/host";
import type { Ctx, EngineInfo, Tx } from "@mayotray/host";
import {
  audit, check, fields, impact, inspection, kitId, mutationDiff, preview, snapshot, trace, tx,
} from "./protocol.js";
import type { Edit, Flip, Mutation, PolicyOptions, Request, Snapshot } from "./types.js";

export const policyWasmUrl = (() => {
  try { return new URL("./wasm/mayotray_policy.wasm", import.meta.url); } catch { return undefined; }
})();

const capabilities = [
  "apply", "audit", "fork", "impact", "init", "inspect", "preview", "trace", "transition", "validate",
] as const;
const refusals = [
  "InvalidRequest", "UnsupportedVersion", "InvalidContext", "EngineMismatch", "LimitExceeded", "InvalidVocabulary",
  "UnknownEnum", "UnknownEnumMember", "DeprecatedEnumMember", "UnknownAttribute", "TypeMismatch", "DuplicateRuleId",
  "MissingObligations", "InvalidObligation", "InvalidRule", "NonCanonical",
] as const;
export type PolicyErrorCode = typeof refusals[number] | "Conflict";
export type PolicyErrorDetails = { headTx?: Tx };
export class PolicyError extends HostError {
  constructor(override readonly code: PolicyErrorCode, override readonly details: PolicyErrorDetails = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "PolicyError";
  }
}

export type PolicyInfo = EngineInfo & { kit: typeof kitId; schema: 1 };
type StateInput = { state: Snapshot };
type MutationInput = StateInput & { baseTx: Tx; ctx: Ctx };
type Candidate = StateInput & { ctx: Ctx; edits: readonly Edit[] };

function validFlips(flips: readonly Flip[], length: number) {
  return flips.every(({ index, before, after }, i) =>
    index < length && before !== after && (i === 0 || index > flips[i - 1]!.index));
}

export function createPolicy({ wasm }: PolicyOptions) {
  const engine = loadEngine(wasm, { kit: kitId });
  const { info } = engine;
  check(capabilities.every(op => info.capabilities.includes(op)));

  function call(op: typeof capabilities[number], input: object): unknown {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.hasOwn(input, "v") || Object.hasOwn(input, "op")) throw new PolicyError("InvalidRequest");
    let reply;
    try {
      const frame = op === "preview" ? { v: 1, op, requests: [] } : { v: 1, op };
      reply = engine.run(Object.defineProperties(frame, Object.getOwnPropertyDescriptors(input)));
    } catch (cause) {
      if (cause instanceof TypeError) throw new PolicyError("InvalidRequest", {}, { cause });
      throw cause;
    }
    if (reply.ok) return reply.value;
    const { code, details } = reply;
    if (code === "Conflict") {
      check(fields(details, "headTx") && tx(details.headTx));
      throw new PolicyError(code, { headTx: details.headTx });
    }
    const known = refusals.find(candidate => candidate === code);
    check(known !== undefined && fields(details));
    throw new PolicyError(known);
  }

  function genesis(op: "init" | "fork", input: { ctx: Ctx } | StateInput) {
    const value = call(op, input);
    check(fields(value, "state") && snapshot(value.state) && value.state.tx === "0");
    return { state: value.state };
  }

  function mutate(op: "apply" | "transition", input: MutationInput): Mutation {
    const value = call(op, input);
    check(fields(value, "state", "diff") && snapshot(value.state) && mutationDiff(value.diff) &&
      value.diff.baseTx === input.baseTx && input.baseTx === input.state.tx && value.diff.tx === value.state.tx &&
      BigInt(value.state.tx) === BigInt(input.baseTx) + 1n);
    return { state: value.state, diff: value.diff };
  }

  return {
    info: () => info as PolicyInfo,
    init: (input: { ctx: Ctx }) => genesis("init", input),
    validate(input: StateInput) {
      const value = call("validate", input);
      check(fields(value, "tx") && tx(value.tx) && value.tx === input.state.tx);
      if (!snapshot(input.state)) throw new PolicyError("InvalidRequest");
      return { tx: value.tx };
    },
    fork: (input: StateInput) => genesis("fork", input),
    apply: (input: MutationInput & { edits: readonly Edit[] }) => mutate("apply", input),
    transition: (input: MutationInput & { target: Snapshot }) => mutate("transition", input),
    inspect(input: StateInput) {
      const value = call("inspect", input);
      check(inspection(value) && value.tx === input.state.tx);
      return value;
    },
    audit(input: StateInput) {
      const value = call("audit", input);
      check(audit(value) && value.tx === input.state.tx);
      return value;
    },
    trace(input: StateInput & { request: Request }) {
      const value = call("trace", input);
      check(trace(value) && value.tx === input.state.tx);
      if (value.decision !== "deny") {
        check(!value.errors.length && !value.matchedForbids.length);
        if (value.decision === "allow") {
          check(value.reason === "Permit" && value.matchedPermits.length && !value.matchedApprovals.length);
        } else {
          check(value.reason === "RequireApproval" && value.matchedApprovals.length && value.obligations.length);
        }
      }
      check(value.decision === "require_approval" || !value.obligations.length);
      return value;
    },
    impact(input: Candidate & { requests: readonly Request[] }) {
      const value = call("impact", input);
      check(impact(value) && value.tx === input.state.tx && validFlips(value.flips, input.requests.length));
      return value;
    },
    preview(input: Candidate & { requests?: readonly Request[] }) {
      const value = call("preview", input);
      check(preview(value) && value.diff.baseTx === input.state.tx && value.audit.tx === value.diff.tx &&
        BigInt(value.diff.tx) === BigInt(value.diff.baseTx) + 1n && validFlips(value.flips, input.requests?.length ?? 0));
      return value;
    },
  };
}

export type PolicyClient = ReturnType<typeof createPolicy>;
