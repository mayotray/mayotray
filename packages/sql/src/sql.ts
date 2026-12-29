import { canonical, HostError, loadEngine } from "@mayotray/host";
import type { Ctx, EngineInfo, Tx } from "@mayotray/host";
import { check, explainResult, fields, kitId, queryResult, snapshot, tx, validateDiff } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type { Edit, ExplainResult, Mutation, QueryResult, Snapshot, WasmSource } from "./types.js";

export const sqlWasmUrl = (() => {
  try { return new URL("./wasm/mayotray_sql.wasm", import.meta.url); } catch { return undefined; }
})();
export type SqlOptions = { wasm: WasmSource };
export type SqlInfo = EngineInfo & { kit: "mayotray.sql"; schema: 1 };

type StateInput = { state: Snapshot };
type MutationInput = StateInput & { baseTx: Tx; ctx: Ctx };

const plainRefusals = [
  "InvalidRequest", "UnsupportedVersion", "EngineMismatch", "InvalidContext", "LimitExceeded",
  "InvalidQuery", "Overflow", "DependencyCycle",
] as const;
export type SqlErrorCode = typeof plainRefusals[number] | "Conflict";
export type SqlErrorDetails = { headTx?: Tx };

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

export function createSql({ wasm }: SqlOptions) {
  const engine = loadEngine(wasm, { kit: kitId });
  const { info } = engine;
  check(info.hooks.length === 0 && info.capabilities.length === Object.keys(operations).length &&
    Object.keys(operations).every(op => info.capabilities.includes(op)));

  function call(op: Operation, input: object): unknown {
    let reply;
    try {
      if (!fields(input, ...operations[op])) throw new SqlError("InvalidRequest");
      const prototype = Object.getPrototypeOf(input);
      if (prototype !== Object.prototype && prototype !== null) throw new SqlError("InvalidRequest");
      reply = engine.run(Object.defineProperties({ v: 1, op }, Object.getOwnPropertyDescriptors(input)));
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
    return { state: value.state, diff: value.diff };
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
      return { state: value.state };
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
      return { state: value.state };
    },
    apply: (input: MutationInput & { edits: readonly Edit[] }) => mutate("apply", input),
    transition(input: MutationInput & { target: Snapshot }) {
      const result = mutate("transition", input);
      check(canonical(result.state) === canonical({ ...input.target, tx: result.state.tx }));
      return result;
    },
    query(input: StateInput & { sql: string }): QueryResult {
      const value = call("query", input);
      check(queryResult(value) && value.tx === input.state.tx);
      return value;
    },
    explain(input: StateInput & { sql: string }): ExplainResult {
      const value = call("explain", input);
      check(explainResult(value) && value.tx === input.state.tx);
      return value;
    },
  };
}

export type SqlClient = ReturnType<typeof createSql>;
