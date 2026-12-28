import { fields, snapshot } from "./snapshot.js";
import { fromRows, toRows } from "./rows.js";
import { EngineError, HostError, canonical, loadEngine } from "@mayotray/host";
import type { Ctx, Tx } from "@mayotray/host";
import type {
  Column, ColumnInput, Edit, Field, Fields, Mutation, MutationDiff, QueryResult, QuerySpec, Snapshot, ViewSpec, WasmSource,
} from "./types.js";

export const tableWasmUrl = (() => {
  try { return new URL("./wasm/table.wasm", import.meta.url); } catch { return undefined; }
})();

const operations = ["apply", "fork", "init", "query", "queryView", "transition", "validate"];

function check(condition: unknown): asserts condition {
  if (!condition) throw new EngineError("EngineProtocol");
}

function diff(value: unknown): value is MutationDiff {
  return fields(value, "v", "baseTx", "tx", "rows", "schemas", "views") && value.v === 1 &&
    typeof value.baseTx === "string" && typeof value.tx === "string" &&
    Array.isArray(value.rows) && Array.isArray(value.schemas) && Array.isArray(value.views);
}

function column(input: ColumnInput): Column {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("Expected a column");
  return { default: null, onDelete: "restrict", required: false, unique: false, ...input };
}

function rowFields(input: Fields): readonly Field[] {
  if (Array.isArray(input)) return input;
  if (!input || typeof input !== "object") throw new TypeError("Expected row fields");
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== null && prototype !== Object.prototype) throw new TypeError("Expected a row field record");
  return Reflect.ownKeys(input).map(column => {
    const entry = Object.getOwnPropertyDescriptor(input, column);
    if (typeof column !== "string" || !entry?.enumerable || !Object.hasOwn(entry, "value")) {
      throw new TypeError("Expected a row field");
    }
    return { column, value: entry.value as Field["value"] };
  });
}

function view({ sort = [], aggregates = [], ...spec }: QuerySpec): ViewSpec {
  return {
    name: "adhoc", filter: null, select: [], limit: null, offset: 0, groupBy: [],
    ...spec,
    sort: sort.map(key => ({ direction: "asc", nulls: "last", ...key })),
    aggregates: aggregates.map(value => ({ column: null, ...value })),
  };
}

function edit(input: Edit, editIndex: number) {
  try {
    switch (input.op) {
      case "createTable": return { ...input, columns: input.columns.map(column) };
      case "addColumn": return { ...input, column: column(input.column) };
      case "insertRow":
      case "upsertRow": return { ...input, values: rowFields(input.values) };
      case "updateRow": return { ...input, patch: rowFields(input.patch) };
      case "defineView": return { ...input, view: view(input.view) };
      default: return input;
    }
  } catch (cause) {
    throw new HostError("InvalidEdit", { editIndex }, { cause });
  }
}

export function int64(value: bigint | string | number): readonly ["int64", string] {
  if ((typeof value === "number" && (!Number.isSafeInteger(value) || Object.is(value, -0))) ||
      (typeof value === "string" && !/^(?:0|-?[1-9][0-9]{0,18})$/.test(value)) ||
      (typeof value !== "bigint" && typeof value !== "number" && typeof value !== "string")) {
    throw new RangeError("Expected a canonical signed 64-bit integer");
  }
  const number = BigInt(value);
  if (typeof value === "string" && String(number) !== value) throw new RangeError("Expected a canonical signed 64-bit integer");
  if (number !== BigInt.asIntN(64, number)) throw new RangeError("Integer outside signed 64-bit range");
  return ["int64", String(number)];
}

export function float64(value: number): readonly ["float64", string] {
  const bits = new DataView(new ArrayBuffer(8));
  bits.setFloat64(0, value, false);
  return ["float64", bits.getBigUint64(0, false).toString(16).padStart(16, "0")];
}

type StateInput = { state: Snapshot };
type MutationInput = StateInput & { baseTx: Tx; ctx: Ctx };
export type QueryInput = { table: string; spec?: QuerySpec };
export type QueryViewInput = { table: string; name: string };

export function createTable(options: { wasm: WasmSource }): ReturnType<typeof openTable>;
export function createTable(wasm: WasmSource): ReturnType<typeof openTable>;
export function createTable(source: WasmSource | { wasm: WasmSource }) {
  return openTable("wasm" in source ? source.wasm : source);
}

function openTable(wasm: WasmSource) {
  const engine = loadEngine(wasm, { kit: "mayotray.table" });
  const { info } = engine;
  check(operations.every(op => info.capabilities.includes(op)));

  function call(op: string, input: object): unknown {
    if (Object.hasOwn(input, "op") || Object.hasOwn(input, "v")) throw new HostError("InvalidRequest");
    let reply;
    try {
      const request = Object.defineProperties({ op, v: 1 }, Object.getOwnPropertyDescriptors(input));
      reply = engine.run(request);
    } catch (cause) {
      if (cause instanceof EngineError) throw cause;
      throw new HostError("InvalidRequest", {}, { cause });
    }
    if (!reply.ok) throw new HostError(reply.code, reply.details);
    return reply.value;
  }

  function genesis(op: "init" | "fork", input: { ctx: Ctx } | StateInput) {
    const result = call(op, input);
    check(fields(result, "state") && snapshot(result.state) && result.state.tx === "0" &&
      canonical(result.state.ctx) === canonical("state" in input ? input.state.ctx : input.ctx));
    return { state: result.state };
  }

  function mutate<T extends MutationInput>(op: "apply" | "transition", input: T): Mutation {
    const result = call(op, input);
    check(fields(result, "state", "diff") && snapshot(result.state) && diff(result.diff) &&
      input.baseTx === input.state.tx && result.diff.baseTx === input.baseTx && result.diff.tx === result.state.tx &&
      result.state.tx === String(BigInt(input.baseTx) + 1n) && canonical(result.state.ctx) === canonical(input.ctx));
    return { state: result.state, diff: result.diff };
  }

  function queryResult<T extends StateInput>(op: "query" | "queryView", input: T): QueryResult {
    const result = call(op, input);
    check((fields(result, "tx", "rows") && Array.isArray(result.rows) ||
      fields(result, "tx", "groups") && Array.isArray(result.groups)) && result.tx === input.state.tx);
    return result as QueryResult;
  }

  return {
    info: () => info,
    fromRows,
    toRows,
    init: (input: { ctx: Ctx }) => genesis("init", input),
    validate(input: StateInput) {
      const result = call("validate", input);
      check(fields(result, "tx") && result.tx === input.state.tx);
      return { tx: input.state.tx };
    },
    apply(input: MutationInput & { edits: readonly Edit[] }): Mutation {
      if (!Array.isArray(input.edits)) throw new HostError("InvalidRequest");
      return mutate("apply", { ...input, edits: input.edits.map(edit) });
    },
    transition: (input: MutationInput & { target: Snapshot }): Mutation => mutate("transition", input),
    fork: (input: StateInput) => genesis("fork", input),
    query({ spec = {}, ...input }: StateInput & QueryInput): QueryResult {
      let formatted;
      try {
        formatted = view(spec);
      } catch (cause) {
        throw new HostError("InvalidRequest", {}, { cause });
      }
      const request = { ...input, spec: formatted };
      return queryResult("query", request);
    },
    queryView: (input: StateInput & QueryViewInput): QueryResult => queryResult("queryView", input),
  };
}

export type TableClient = ReturnType<typeof createTable>;
