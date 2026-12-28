import { canonical, HostError, loadEngine } from "@mayotray/host";
import type { Ctx, EngineInfo, Tx } from "@mayotray/host";
import { binding, check, diff, explanation, fact, fields, list, snapshot, tx } from "./codec.js";
import type { BindingRow, DerivedResult, Edit, ExplanationResult, Fact, Mutation, Query, QueryResult, Snapshot } from "./model.js";

export type WasmSource = WebAssembly.Module | BufferSource;
export type FactsInfo = EngineInfo & { kit: "mayotray.facts"; schema: 1 };
export type Apply = { state: Snapshot; baseTx?: Tx; ctx?: Ctx; edits: Edit[] };
export type Transition = Omit<Apply, "edits"> & { target: Snapshot };

export interface Facts {
  info(): FactsInfo;
  init(input?: { ctx?: Ctx }): { state: Snapshot };
  validate(input: { state: Snapshot }): { tx: Tx };
  apply(input: Apply): Mutation;
  transition(input: Transition): Mutation;
  fork(input: { state: Snapshot }): { state: Snapshot };
  query(input: Query & { state: Snapshot }): QueryResult;
  explain(input: { state: Snapshot; fact: Fact }): ExplanationResult;
  derived(input: { state: Snapshot }): DerivedResult;
}

export class FactsRefusal extends HostError {
  constructor(code: string, details: Record<string, unknown> = {}) {
    super(code, details);
    this.name = "FactsRefusal";
  }
}

export const defaultContext: Readonly<Ctx> = Object.freeze({
  clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e",
});

const capabilities = ["apply", "derived", "explain", "fork", "init", "query", "transition", "validate"];

export function createFacts(options: { wasm: WasmSource }): Facts;
export function createFacts(wasm: WasmSource): Facts;
export function createFacts(source: WasmSource | { wasm: WasmSource }): Facts {
  const wasm = "wasm" in source ? source.wasm : source;
  const engine = loadEngine(wasm);
  const { info } = engine;
  if (!("kit" in info) || info.kit !== "mayotray.facts" || info.schema !== 1) {
    throw new FactsRefusal("EngineMismatch", { expected: "mayotray.facts", actual: "kit" in info ? info.kit : info.engine });
  }
  check(capabilities.every(op => info.capabilities.includes(op)));
  const factsInfo = Object.freeze({ ...info, kit: "mayotray.facts", schema: 1 } satisfies FactsInfo);

  function call(op: string, input: object): unknown {
    const reply = engine.run({ ...input, op, v: 1 });
    if (!reply.ok) throw new FactsRefusal(reply.code, reply.details);
    return reply.value;
  }

  function genesis(op: "init" | "fork", input: { ctx: Ctx } | { state: Snapshot }) {
    const value = call(op, input);
    check(fields(value, "state") && snapshot(value.state) && value.state.tx === "0");
    return { state: value.state };
  }

  function mutate(op: "apply" | "transition", input: Apply | Transition): Mutation {
    const { ctx = defaultContext, baseTx = input.state.tx, ...args } = input;
    const value = call(op, { ...args, ctx, baseTx });
    check(fields(value, "diff", "state") && snapshot(value.state) && diff(value.diff) &&
      value.diff.baseTx === baseTx && baseTx === input.state.tx &&
      value.diff.tx === value.state.tx && BigInt(value.state.tx) === BigInt(baseTx) + 1n);
    return { state: value.state, diff: value.diff };
  }

  return {
    info: () => factsInfo,
    init: ({ ctx = defaultContext } = {}) => genesis("init", { ctx }),
    validate({ state }) {
      const value = call("validate", { state });
      check(fields(value, "tx") && tx(value.tx) && value.tx === state.tx);
      return { tx: value.tx };
    },
    apply: input => mutate("apply", input),
    transition: input => mutate("transition", input),
    fork: ({ state }) => genesis("fork", { state }),
    query({ state, goal, select, filters = [], limit = null }) {
      const value = call("query", { state, goal, select, filters, limit });
      check(fields(value, "tx", "rows") && tx(value.tx) && value.tx === state.tx &&
        list(value.rows, (row): row is BindingRow =>
          fields(row, "bindings") && list(row.bindings, binding) && row.bindings.length === select.length &&
          row.bindings.every(({ name }, i) => name === select[i])));
      return { tx: value.tx, rows: value.rows };
    },
    explain({ state, fact }) {
      const value = call("explain", { state, fact });
      check(fields(value, "tx", "explanation") && tx(value.tx) && value.tx === state.tx &&
        explanation(value.explanation) && canonical(value.explanation.fact) === canonical(fact));
      return { tx: value.tx, explanation: value.explanation };
    },
    derived({ state }) {
      const value = call("derived", { state });
      check(fields(value, "tx", "facts") && tx(value.tx) && value.tx === state.tx && list(value.facts, fact));
      return { tx: value.tx, facts: value.facts };
    },
  };
}
