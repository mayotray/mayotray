import { canonical, HostError, loadEngine } from "@mayotray/host";
import type { Ctx, EngineInfo, Tx } from "@mayotray/host";
import { check, explainResult, fields, kitId, queryResult, snapshot, tx, validateDiff } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type { Cell, Edit, ExplainResult, Mutation, QueryResult, Snapshot, WasmSource } from "./types.js";

export const sqlWasmUrl = (() => {
  try { return new URL("./wasm/mayotray_sql.wasm", import.meta.url); } catch { return undefined; }
})();
export type SqlOptions = { wasm: WasmSource };
export type SqlInfo = EngineInfo & { kit: "mayotray.sql"; schema: 1 };

type StateInput = { state: Snapshot };
type ReadInput = StateInput & { sql: string; params?: readonly Cell[] };
type MutationInput = StateInput & { baseTx: Tx; ctx: Ctx };

const plainRefusals = [
  "InvalidRequest", "UnsupportedVersion", "EngineMismatch", "InvalidContext", "LimitExceeded",
  "InvalidQuery", "Overflow", "DependencyCycle",
] as const;
export type SqlErrorCode = typeof plainRefusals[number] | "Conflict";
export type SqlErrorDetails = { headTx?: Tx; reason?: string; observed?: number; limit?: number };

export class SqlError extends HostError {
  constructor(override readonly code: SqlErrorCode, override readonly details: SqlErrorDetails = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "SqlError";
  }
}

function refusal(code: string, details: Record<string, unknown>): SqlError {
  if (code === "Conflict") {
    check(fields(details, "headTx") && tx(details.headTx));
    return new SqlError(code, { headTx: details.headTx });
  }
  if ((code === "InvalidQuery" || code === "LimitExceeded") && fields(details, "reason", "observed", "limit")) {
    const { reason, observed, limit } = details;
    check(typeof reason === "string" && reason.length > 0 &&
      typeof observed === "number" && Number.isSafeInteger(observed) && observed >= 0 &&
      typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 0);
    return new SqlError(code, { reason, observed, limit });
  }
  const known = plainRefusals.find(candidate => candidate === code);
  check(known !== undefined && fields(details));
  return new SqlError(known);
}

const operations = {
  apply: ["state", "baseTx", "ctx", "edits"],
  explain: ["state", "sql"],
  fork: ["state"],
  init: ["ctx"],
  query: ["state", "sql"],
  transition: ["state", "baseTx", "ctx", "target"],
  validate: ["state"],
} as const;
type Operation = keyof typeof operations;

function freezeSnapshot(value: object): void {
  for (const child of Object.values(value)) {
    if (child !== null && typeof child === "object") freezeSnapshot(child);
  }
  Object.freeze(value);
}

export function createSql({ wasm }: SqlOptions) {
  const engine = loadEngine(wasm, { kit: kitId });
  const materializations = new WeakSet<Snapshot>();
  let lastImport: string | undefined;
  const { info } = engine;
  check(info.hooks.length === 0 && info.capabilities.length === Object.keys(operations).length &&
    Object.keys(operations).every(op => info.capabilities.includes(op)));

  function remember(state: Snapshot) {
    if (state.sql_views.length) {
      freezeSnapshot(state);
      materializations.add(state);
    }
    return state;
  }

  function verifyImport(state: Snapshot): Snapshot {
    if (materializations.has(state)) return state;
    const views = Object.getOwnPropertyDescriptor(state, "sql_views")?.value;
    if (!Array.isArray(views) || !views.length) return state;
    const encoded = canonical(state);
    const copy: Snapshot = JSON.parse(encoded);
    if (encoded !== lastImport) {
      const result = call("validate", { state: copy });
      check(fields(result, "tx") && result.tx === copy.tx);
      lastImport = encoded;
    }
    return copy;
  }

  function call(op: Operation, input: object): unknown {
    let reply;
    try {
      if (!fields(input, ...operations[op]) &&
          !((op === "query" || op === "explain") && fields(input, ...operations[op], "params"))) {
        throw new SqlError("InvalidRequest");
      }
      const prototype = Object.getPrototypeOf(input);
      if (prototype !== Object.prototype && prototype !== null) throw new SqlError("InvalidRequest");
      const descriptors = Object.getOwnPropertyDescriptors(input);
      if (op !== "validate" && op !== "fork" && descriptors.state && Object.hasOwn(descriptors.state, "value")) {
        descriptors.state.value = verifyImport(descriptors.state.value);
      }
      const request = Object.defineProperties({ v: 1, op }, descriptors);
      reply = engine.run(request);
      if (!reply.ok && reply.code === "LimitExceeded" && fields(reply.details)) {
        const observed = new TextEncoder().encode(canonical(request)).length;
        if (observed > 8388608) throw new SqlError("LimitExceeded", { reason: "frameBytes", observed, limit: 8388608 });
      }
    } catch (cause) {
      if (cause instanceof TypeError) throw new SqlError("InvalidRequest", {}, { cause });
      throw cause;
    }
    if (!reply.ok) throw refusal(reply.code, reply.details);
    return reply.value;
  }

  function mutate(op: "apply" | "transition", input: MutationInput): Mutation {
    const value = call(op, input);
    check(fields(value, "state", "diff") && snapshot(value.state) && input.state.tx === input.baseTx &&
      validateDiff(value.diff, input.baseTx, value.state.tx));
    return { state: remember(value.state), diff: value.diff };
  }

  return {
    info: (): SqlInfo => info,
    fromRows,
    toRows,
    validateDiff,
    init(input: { ctx: Ctx }) {
      const value = call("init", input);
      check(fields(value, "state") && snapshot(value.state) && value.state.tx === "0" &&
        !value.state.sql_tables.length && !value.state.sql_views.length);
      return { state: remember(value.state) };
    },
    validate(input: StateInput) {
      const value = call("validate", input);
      check(fields(value, "tx") && tx(value.tx) && value.tx === input.state.tx);
      return { tx: value.tx };
    },
    fork(input: StateInput) {
      const value = call("fork", input);
      check(fields(value, "state") && snapshot(value.state) &&
        canonical(value.state) === canonical({ ...input.state, tx: "0" }));
      return { state: remember(value.state) };
    },
    apply: (input: MutationInput & { edits: readonly Edit[] }) => mutate("apply", input),
    transition(input: MutationInput & { target: Snapshot }) {
      const result = mutate("transition", input);
      check(canonical(result.state) === canonical({ ...input.target, tx: result.state.tx }));
      return result;
    },
    query(input: ReadInput): QueryResult {
      const value = call("query", input);
      check(queryResult(value) && value.tx === input.state.tx);
      return value;
    },
    explain(input: ReadInput): ExplainResult {
      const value = call("explain", input);
      check(explainResult(value) && value.tx === input.state.tx);
      return value;
    },
  };
}

export type SqlClient = ReturnType<typeof createSql>;
