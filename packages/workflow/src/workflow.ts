import { canonical, EngineError, HostError, loadEngine } from "@mayotray/host";
import type { Ctx, Row, Tx } from "@mayotray/host";
import { diff, fields, id, slaChecks, snapshot, tx } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type {
  ApprovalStatus, Blueprint, Edit, Mutation, Selector, WorkflowInfo, WorkflowRef, SlaCheck, Snapshot, WasmSource,
} from "./types.js";

export const workflowWasmUrl = (() => {
  try { return new URL("./wasm/workflow.wasm", import.meta.url); } catch { return undefined; }
})();

const operations = ["apply", "checkSlas", "fork", "init", "transition", "validate"] as const;
const simpleRefusals = [
  "InvalidRequest", "UnsupportedVersion", "EngineMismatch", "InvalidSnapshot", "InvalidContext", "InvalidBlueprint",
  "InvalidTimestamp", "InvalidTransition", "UnknownInstance", "KeyMismatch", "PendingApproval", "LimitExceeded",
] as const;
export type WorkflowErrorCode = typeof simpleRefusals[number] | "Conflict" | "Unreachable" | "DeadEnd" |
  "MissingField" | "GuardFailed" | "SelfApproval" | "DuplicateApproval" | "Ineligible" | "QuorumMissing";
export type WorkflowErrorDetails = {
  readonly headTx?: Tx;
  readonly field?: string;
  readonly actor?: string;
  readonly state?: string;
  readonly missingActors?: readonly string[];
  readonly missingRoles?: readonly string[];
  readonly needed?: number;
};

export class WorkflowError extends HostError {
  constructor(override readonly code: WorkflowErrorCode, override readonly details: WorkflowErrorDetails = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "WorkflowError";
  }
}

export function workflowRef<S extends Selector>(selector: S, key: string): WorkflowRef<S> {
  if ((selector !== "state" && selector !== "approval") || !id(key)) throw new WorkflowError("InvalidRequest");
  return { named: { namespace: `mayotray.workflow.${selector}`, key } };
}

export function selectWorkflow(state: Snapshot, ref: WorkflowRef<"approval">): { kind: "text"; value: ApprovalStatus };
export function selectWorkflow(state: Snapshot, ref: WorkflowRef<Selector>): { kind: "text"; value: string };
export function selectWorkflow(state: Snapshot, { named }: WorkflowRef<Selector>) {
  const item = state.instances.find(row => row.id === named.key);
  if (!item) throw new WorkflowError("UnknownInstance");
  if (named.namespace === "mayotray.workflow.state") return { kind: "text", value: item.state };
  if (named.namespace === "mayotray.workflow.approval") return { kind: "text", value: item.status };
  throw new WorkflowError("InvalidRequest");
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new EngineError("EngineProtocol");
}

function refusal(code: string, details: Record<string, unknown>): WorkflowError {
  if (code === "Conflict") {
    check(fields(details, ["headTx"]) && tx(details.headTx));
    return new WorkflowError(code, { headTx: details.headTx });
  }
  if (code === "DeadEnd" || code === "Unreachable") {
    check(fields(details, ["state"]) && id(details.state));
    return new WorkflowError(code, { state: details.state });
  }
  if (code === "MissingField" || code === "GuardFailed") {
    check(fields(details, ["field"]) && id(details.field));
    return new WorkflowError(code, { field: details.field });
  }
  if (code === "SelfApproval" || code === "DuplicateApproval" || code === "Ineligible") {
    check(fields(details, ["actor"]) && id(details.actor));
    return new WorkflowError(code, { actor: details.actor });
  }
  if (code === "QuorumMissing") {
    const { missingActors, missingRoles, needed } = details;
    check(fields(details, ["missingActors", "missingRoles", "needed"]) &&
      Array.isArray(missingActors) && missingActors.every(id) && Array.isArray(missingRoles) && missingRoles.every(id) &&
      typeof needed === "number" && Number.isSafeInteger(needed) && needed > 0 && needed <= 64);
    return new WorkflowError(code, { missingActors, missingRoles, needed });
  }
  const simple = simpleRefusals.find(candidate => candidate === code);
  check(simple !== undefined && fields(details, []));
  return new WorkflowError(simple);
}

type StateInput = { state: Snapshot };
type MutationInput = StateInput & { baseTx: Tx; ctx: Ctx };
export type InitInput = { ctx: Ctx; blueprint: Blueprint };
export type ApplyInput = MutationInput & { edits: readonly Edit[] };
export type TransitionInput = MutationInput & { target: Snapshot };
export type CheckSlasInput = StateInput & { atUtc: number };

export interface WorkflowClient {
  info(): WorkflowInfo;
  init(input: InitInput): { state: Snapshot };
  validate(input: StateInput): { tx: Tx };
  apply(input: ApplyInput): Mutation;
  transition(input: TransitionInput): Mutation;
  fork(input: StateInput): { state: Snapshot };
  checkSlas(input: CheckSlasInput): SlaCheck[];
  toRows(state: Snapshot): Row[];
  fromRows(rows: readonly Row[]): Snapshot;
}

export function createWorkflow({ wasm }: { wasm: WasmSource }): WorkflowClient {
  const engine = loadEngine(wasm, { kit: "mayotray.workflow" });
  const { info } = engine;
  check(operations.every(op => info.capabilities.includes(op)));

  function call(op: typeof operations[number], input: object): unknown {
    let reply;
    try {
      if (input === null || typeof input !== "object" || Array.isArray(input) ||
          Object.hasOwn(input, "v") || Object.hasOwn(input, "op")) throw new WorkflowError("InvalidRequest");
      reply = engine.run(Object.defineProperties({ v: 1, op }, Object.getOwnPropertyDescriptors(input)));
    } catch (cause) {
      if (cause instanceof EngineError || cause instanceof WorkflowError) throw cause;
      if (cause instanceof TypeError) throw new WorkflowError("InvalidRequest", {}, { cause });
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
    check(fields(value, ["state", "diff"]) && snapshot(value.state) && diff(value.diff, input.baseTx, value.state.tx) &&
      input.baseTx === input.state.tx &&
      BigInt(value.state.tx) === BigInt(input.baseTx) + 1n && canonical(value.state.ctx) === canonical(input.ctx));
    return { state: value.state, diff: value.diff };
  }

  return {
    info: () => info as WorkflowInfo,
    init: input => genesis("init", input),
    validate(input) {
      const value = call("validate", input);
      check(fields(value, ["tx"]) && tx(value.tx) && value.tx === input.state.tx);
      return { tx: value.tx };
    },
    apply: input => mutate("apply", input),
    transition: input => mutate("transition", input),
    fork: input => genesis("fork", input),
    checkSlas(input) {
      const value = call("checkSlas", input);
      check(slaChecks(value));
      return value;
    },
    toRows,
    fromRows,
  };
}
