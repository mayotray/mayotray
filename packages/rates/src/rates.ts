import { canonical, EngineError, HostError, loadEngine, type Ctx, type Tx } from "@mayotray/host";
import { check, diff, fields, kitId, result, snapshot, tx } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type {
  Edit, Mutation, MutationInput, Quote, RateTable, StateInput, Tax, WasmSource,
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
export type RatesErrorDetails = { headTx?: Tx; reason?: string; limit?: number; observed?: number };
export class RatesError extends HostError {
  constructor(override readonly code: RatesErrorCode, override readonly details: RatesErrorDetails = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "RatesError";
  }
}

export function createRates({ wasm }: { wasm: WasmSource }) {
  const engine = loadEngine(wasm, { kit: kitId });
  check(capabilities.every(op => engine.info.capabilities.includes(op)));

  function call(op: typeof capabilities[number] | "transition", input: object): unknown {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.hasOwn(input, "v") || Object.hasOwn(input, "op")) throw new RatesError("InvalidRequest");
    let reply;
    try {
      reply = engine.run(Object.defineProperties({ v: 1, op }, Object.getOwnPropertyDescriptors(input)));
    } catch (cause) {
      if (cause instanceof EngineError) throw cause;
      throw new RatesError("InvalidRequest", {}, { cause });
    }
    if (!reply.ok) {
      const { code, details } = reply;
      check(errors.some(name => name === code));
      if (code === "Conflict") check(fields(details, ["headTx"]) && tx(details.headTx));
      else if (code === "LimitExceeded" && Object.keys(details).length) {
        check(fields(details, ["reason", "observed", "limit"]) && typeof details.reason === "string" &&
          typeof details.limit === "number" && typeof details.observed === "number" && details.observed > details.limit);
      } else check(fields(details, []));
      throw new RatesError(code as RatesErrorCode, details);
    }
    return reply.value;
  }

  function genesis(op: "init" | "fork", input: { ctx: Ctx } | StateInput) {
    const result = call(op, input);
    check(fields(result, ["state"]) && snapshot(result.state) && result.state.tx === "0");
    if ("state" in input) check(canonical(result.state) === canonical({ ...input.state, tx: "0" }));
    else check(result.state.tables.length === 0);
    return { state: result.state };
  }

  function apply(input: MutationInput & { edits: readonly Edit[] }): Mutation {
    const result = call("apply", input);
    check(fields(result, ["state", "diff"]) && snapshot(result.state) && diff(result.diff) &&
      input.baseTx === input.state.tx && result.diff.baseTx === input.baseTx &&
      result.diff.tx === result.state.tx && BigInt(result.state.tx) === BigInt(input.baseTx) + 1n);
    return { state: result.state, diff: result.diff };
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
