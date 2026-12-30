import { canonical, HostError, loadEngine, type Ctx, type Kit, type Tx } from "@mayotray/host";
import { check, diff, fields, integer, metrics, plan, sla, snapshot, tx } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type {
  Action, Agent, Dispatch, DispatchPlan, Edit, Item, Metrics, Mutation, MutationDiff, QueueInfo,
  Sla, SlaCalendar, SlaPolicy, Snapshot, WasmSource,
} from "./types.js";

export const queueWasmUrl = (() => {
  try { return new URL("./wasm/queue.wasm", import.meta.url); } catch { return undefined; }
})();

const capabilities = ["apply", "dispatch", "fork", "init", "metrics", "sla", "transition", "validate"] as const;
const simple = [
  "InvalidRequest", "UnsupportedVersion", "InvalidSnapshot", "EngineMismatch", "InvalidContext", "InvalidAgent",
  "InvalidCalendar", "InvalidPolicy", "InvalidItem", "InvalidTransition", "UnknownItem", "TimeRegression", "CapacityExceeded", "Overflow",
] as const;
export type QueueErrorCode = typeof simple[number] | "Conflict" | "LimitExceeded";
export type QueueErrorDetails = { headTx?: Tx; reason?: string; observed?: number; limit?: number };

export class QueueError extends HostError {
  constructor(override readonly code: QueueErrorCode, override readonly details: QueueErrorDetails = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "QueueError";
  }
}

function refusal(code: string, details: Record<string, unknown>) {
  if (code === "Conflict") check(fields(details, ["headTx"]) && tx(details.headTx));
  else if (code === "LimitExceeded") {
    check(Object.keys(details).length === 0 || fields(details, ["reason", "observed", "limit"]) && typeof details.reason === "string" &&
      integer(details.limit, 0) && integer(details.observed, details.limit + 1));
  } else check(simple.some(name => name === code) && fields(details, []));
  return new QueueError(code as QueueErrorCode, details);
}

type State = { state: Snapshot };
type MutationInput = State & { ctx: Ctx; baseTx: Tx };
export type InitInput = {
  ctx: Ctx;
  agents?: readonly Agent[];
  calendars?: readonly SlaCalendar[];
  policies?: readonly SlaPolicy[];
  items?: readonly Item[];
  names?: never[];
};
export type ApplyInput = MutationInput & { edits: readonly Edit[] };
export type TransitionInput = MutationInput & { target: Snapshot };

export interface QueueClient extends Kit<Snapshot, Edit, MutationDiff, never> {
  info(): QueueInfo;
  init(input: InitInput): State;
  apply(input: ApplyInput): Mutation;
  transition(input: TransitionInput): Mutation;
  dispatch(input: State & Dispatch): DispatchPlan;
  metrics(input: State & { asOfMs: number }): Metrics;
  sla(input: State & { itemId: string; asOfMs: number }): Sla;
  pauseSla(input: MutationInput & Action & { reason: string }): Mutation;
  resumeSla(input: MutationInput & Action): Mutation;
  reassign(input: MutationInput & Action & { agentId: string }): Mutation;
  reopen(input: MutationInput & Action & { resetSla?: boolean }): Mutation;
}

export function createQueue({ wasm }: { wasm: WasmSource }): QueueClient {
  const engine = loadEngine(wasm, { kit: "mayotray.queue" });
  const { info } = engine;
  check(capabilities.every(op => info.capabilities.includes(op)));

  function call(op: typeof capabilities[number], input: object): unknown {
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.hasOwn(input, "op") || Object.hasOwn(input, "v")) {
      throw new QueueError("InvalidRequest");
    }
    let reply;
    try {
      reply = engine.run(Object.defineProperties({ v: 1, op }, Object.getOwnPropertyDescriptors(input)));
    } catch (cause) {
      if (cause instanceof TypeError) throw new QueueError("InvalidRequest", {}, { cause });
      throw cause;
    }
    if (!reply.ok) throw refusal(reply.code, reply.details);
    return reply.value;
  }

  function mutate(op: "apply" | "transition", input: ApplyInput | TransitionInput): Mutation {
    const value = call(op, input);
    check(fields(value, ["state", "diff"]) && snapshot(value.state) && diff(value.diff) &&
      value.diff.baseTx === input.baseTx && input.state.tx === input.baseTx && value.state.tx === value.diff.tx &&
      canonical(value.state.ctx) === canonical(input.ctx));
    return { state: value.state, diff: value.diff };
  }

  return {
    info: () => info,
    init(input) {
      if (input && Object.hasOwn(input, "names")) {
        if (!fields(input, ["ctx", "names"]) || !Array.isArray(input.names) || input.names.length !== 0) {
          throw new QueueError("InvalidRequest");
        }
        input = { ctx: input.ctx };
      }
      const value = call("init", input);
      check(fields(value, ["state"]) && snapshot(value.state) && value.state.tx === "0" &&
        canonical(value.state.ctx) === canonical(input.ctx) && value.state.items.length === (input.items?.length ?? 0) &&
        value.state.agents.length === (input.agents?.length ?? 0) && value.state.policies.length === (input.policies?.length ?? 0) &&
        value.state.calendars.length === (input.calendars?.length ?? 0));
      return { state: value.state };
    },
    fork(input) {
      const value = call("fork", input);
      check(fields(value, ["state"]) && snapshot(value.state) && canonical(value.state) === canonical({ ...input.state, tx: "0" }));
      return { state: value.state };
    },
    validate(input) {
      const value = call("validate", input);
      check(fields(value, ["tx"]) && tx(value.tx) && value.tx === input.state.tx);
      return { tx: value.tx };
    },
    apply: input => mutate("apply", input),
    transition: input => mutate("transition", input),
    pauseSla: ({ itemId, atMs, reason, ...base }) => mutate("apply", { ...base, edits: [{ op: "pauseSla", itemId, atMs, reason }] }),
    resumeSla: ({ itemId, atMs, ...base }) => mutate("apply", { ...base, edits: [{ op: "resumeSla", itemId, atMs }] }),
    reassign: ({ itemId, atMs, agentId, ...base }) => mutate("apply", { ...base, edits: [{ op: "reassign", itemId, atMs, agentId }] }),
    reopen: ({ itemId, atMs, resetSla, ...base }) => mutate("apply", {
      ...base, edits: [{ op: "reopen", itemId, atMs, ...(resetSla === undefined ? {} : { resetSla }) }],
    }),
    dispatch(input) {
      const value = call("dispatch", input);
      check(plan(value));
      const queued = new Set(input.state.items.filter(r => r.status === "queued" && r.openedAtMs <= input.atMs).map(r => r.item.id));
      for (const { itemId } of [...value.assignments, ...value.unassigned]) check(queued.delete(itemId));
      check(!queued.size);
      return value;
    },
    metrics(input) {
      const value = call("metrics", input);
      check(metrics(value) && value.agents.length === input.state.agents.length &&
        value.depth === value.byPriority.reduce((n, row) => n + row.count, 0));
      return value;
    },
    sla(input) {
      const value = call("sla", input);
      check(sla(value) && value.itemId === input.itemId);
      return value;
    },
    toRows,
    fromRows,
    validateDiff: (value, baseTx, nextTx) => diff(value) && value.baseTx === baseTx && value.tx === nextTx,
  };
}
