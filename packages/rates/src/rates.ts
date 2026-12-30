import { canonical, EngineError, HostError, loadEngine, type Ctx, type Tx } from "@mayotray/host";
import { check, diff, fields, i64, kitId, result, snapshot, tx } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type {
  Edit, Mutation, MutationInput, Quote, RateTable, Snapshot, StateInput, Tax, WasmSource,
} from "./types.js";

export const ratesWasmUrl = (() => {
  try { return new URL("./wasm/rates.wasm", import.meta.url); } catch { return undefined; }
})();

const capabilities = ["apply", "evaluateQuote", "evaluateTax", "fork", "init", "validate"] as const;
const errors = [
  "InvalidRequest", "UnsupportedVersion", "EngineMismatch", "InvalidContext", "InvalidSnapshot", "Conflict",
  "LimitExceeded", "InvalidRule", "DuplicateVersion", "InvalidLine", "UnknownTable", "CurrencyMismatch",
  "NoRate", "AmbiguousRate", "MissingDependency", "TaxCycle", "Overflow", "AppendOnly",
] as const;
export type RatesErrorCode = typeof errors[number];
export type RatesErrorDetails = {
  headTx?: Tx; reason?: string; limit?: number; observed?: number;
  tableId?: string; lineId?: string; ruleId?: string; dependencyId?: string; asOfMs?: string;
};
export class RatesError extends HostError {
  constructor(override readonly code: RatesErrorCode, override readonly details: RatesErrorDetails = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "RatesError";
  }
}

function freezeSnapshot(value: object) {
  for (const child of Object.values(value)) {
    if (child !== null && typeof child === "object") freezeSnapshot(child);
  }
  Object.freeze(value);
}

const frameLimit = 8 * 1024 * 1024;
type Projection = { state: Snapshot; tiers: number; taxes: number };

function traceCapacity(table: Projection, count: number, pricing: boolean) {
  const perLine = 1024 + (pricing ? 160 * table.tiers : 0) + 2304 * table.taxes;
  return Math.min(frameLimit, Math.max(65536, 4096 + 640 * table.taxes + count * perLine));
}

export function createRates({ wasm }: { wasm: WasmSource }) {
  const engine = loadEngine(wasm, { kit: kitId });
  check(capabilities.every(op => engine.info.capabilities.includes(op)));
  const projections = new WeakMap<Snapshot, Map<string, Projection>>();

  function remember(state: Snapshot) {
    freezeSnapshot(state);
    const tables = new Map<string, Projection>();
    for (const table of state.tables) {
      const tiers = table.rules.reduce((max, { price }) =>
        "tiers" in price ? Math.max(max, price.tiers.length) : max, 1);
      tables.set(table.id, { state: { ...state, tables: [table] }, tiers, taxes: table.taxRules.length });
    }
    projections.set(state, tables);
    return state;
  }

  function call(op: typeof capabilities[number] | "transition", input: object): unknown {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.hasOwn(input, "v") || Object.hasOwn(input, "op")) throw new RatesError("InvalidRequest");
    let reply;
    try {
      const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(input);
      let options;
      if (op === "evaluateQuote" || op === "evaluateTax") {
        const table = projections.get(descriptors.state?.value)?.get(descriptors.tableId?.value);
        const lines = descriptors.lines?.value;
        if (table && descriptors.state) descriptors.state.value = table.state;
        options = { initialOutputCapacity: table && Array.isArray(lines)
          ? traceCapacity(table, lines.length, op === "evaluateQuote") : frameLimit };
      }
      reply = engine.run(Object.defineProperties({ v: 1, op }, descriptors), options);
      if (!reply.ok && reply.code === "LimitExceeded" && fields(reply.details, [])) {
        const observed = new TextEncoder().encode(canonical(Object.defineProperties({ v: 1, op }, descriptors))).length;
        if (observed > frameLimit) throw new RatesError("LimitExceeded", { reason: "frameBytes", observed, limit: frameLimit });
      }
    } catch (cause) {
      if (cause instanceof EngineError || cause instanceof RatesError) throw cause;
      throw new RatesError("InvalidRequest", {}, { cause });
    }
    if (!reply.ok) {
      const { code, details } = reply;
      check(errors.some(name => name === code));
      const locators = ["tableId", "lineId", "ruleId", "dependencyId", "asOfMs"];
      if (code === "Conflict") check(fields(details, ["headTx"]) && tx(details.headTx));
      else {
        if (code === "LimitExceeded" && Object.keys(details).length) {
          check(fields(details, ["reason", "observed", "limit"], locators) && typeof details.reason === "string" &&
            typeof details.limit === "number" && typeof details.observed === "number" && details.observed > details.limit);
        } else check(fields(details, [], locators));
        check(locators.every(k => details[k] === undefined || typeof details[k] === "string") &&
          (details.asOfMs === undefined || i64(details.asOfMs)));
      }
      throw new RatesError(code as RatesErrorCode, details);
    }
    return reply.value;
  }

  function genesis(op: "init" | "fork", input: { ctx: Ctx } | StateInput) {
    const result = call(op, input);
    check(fields(result, ["state"]) && snapshot(result.state) && result.state.tx === "0");
    if ("state" in input) check(canonical(result.state) === canonical({ ...input.state, tx: "0" }));
    else check(result.state.tables.length === 0);
    return { state: remember(result.state) };
  }

  function apply(input: MutationInput & { edits: readonly Edit[] }): Mutation {
    const result = call("apply", input);
    check(fields(result, ["state", "diff"]) && snapshot(result.state) && diff(result.diff) &&
      input.baseTx === input.state.tx && result.diff.baseTx === input.baseTx &&
      result.diff.tx === result.state.tx && BigInt(result.state.tx) === BigInt(input.baseTx) + 1n);
    return { state: remember(result.state), diff: result.diff };
  }

  function evaluate(op: "evaluateQuote" | "evaluateTax", input: StateInput & (Quote | Tax)) {
    const value = call(op, input);
    check(result(value, input, op === "evaluateQuote"));
    return value;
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
    append({ table, ...input }: MutationInput & { table: RateTable }) {
      return apply({ ...input, edits: [{ op: "append", table }] });
    },
    evaluateQuote: (input: StateInput & Quote) => evaluate("evaluateQuote", input),
    evaluateTax: (input: StateInput & Tax) => evaluate("evaluateTax", input),
  };
}

export type RatesClient = ReturnType<typeof createRates>;
