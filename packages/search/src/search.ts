import { canonical, HostError, loadEngine } from "@mayotray/host";
import type { Ctx, EngineInfo, Tx } from "@mayotray/host";
import { check, fields, kitId, mutationDiff, nat, queryResult, snapshot, tx } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type { Edit, Mutation, Query, QueryResult, Snapshot, WasmSource } from "./types.js";

export const searchWasmUrl = (() => {
  try { return new URL("./wasm/mayotray_search.wasm", import.meta.url); } catch { return undefined; }
})();
export type SearchOptions = { wasm: WasmSource };
export type SearchInfo = EngineInfo & { kit: "mayotray.search"; schema: 1 };

type StateInput = { state: Snapshot };
type MutationInput = StateInput & { baseTx: Tx; ctx: Ctx };

const plainRefusals = ["InvalidRequest", "UnsupportedVersion", "EngineMismatch", "InvalidContext", "LimitExceeded"] as const;
const limitReasons = [
  "documents", "documentBytes", "sourceBytes", "snapshotBytes", "edits", "facets", "facetEntries", "facetValueBytes",
  "keyBytes", "stopWords", "stopWordBytes", "queryTerms", "queryBytes", "filterDepth", "filterNodes", "filterValues",
  "queryLimit", "maxHighlightsPerDoc", "maxHighlights", "frameBytes", "frameNodes", "frameDepth", "frameStringBytes", "txIncrement",
] as const;
export type SearchErrorCode = typeof plainRefusals[number] | "Conflict";
export type SearchLimitReason = typeof limitReasons[number];
export type SearchErrorDetails = { headTx?: Tx; reason?: SearchLimitReason; observed?: number; limit?: number };

export class SearchError extends HostError {
  constructor(override readonly code: SearchErrorCode, override readonly details: SearchErrorDetails = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "SearchError";
  }
}

function refusal(code: string, details: Record<string, unknown>): SearchError {
  if (code === "Conflict") {
    check(fields(details, "headTx") && tx(details.headTx));
    return new SearchError(code, { headTx: details.headTx });
  }
  if (code === "LimitExceeded" && fields(details, "reason", "observed", "limit")) {
    const reason = limitReasons.find(candidate => candidate === details.reason);
    const { observed, limit } = details;
    check(reason !== undefined && nat(observed) && nat(limit) && observed > limit);
    return new SearchError(code, { reason, observed, limit });
  }
  const known = plainRefusals.find(candidate => candidate === code);
  check(known !== undefined && fields(details));
  return new SearchError(known);
}

const operations = {
  apply: ["state", "baseTx", "ctx", "edits"],
  fork: ["state"],
  init: ["ctx"],
  query: ["state", "query"],
  transition: ["state", "baseTx", "ctx", "target"],
  validate: ["state"],
} as const;
type Operation = keyof typeof operations;

export function createSearch({ wasm }: SearchOptions) {
  const engine = loadEngine(wasm, { kit: kitId });
  const { info } = engine;
  check(Object.keys(operations).every(op => info.capabilities.includes(op)));

  function call(op: Operation, input: object): unknown {
    let reply;
    try {
      if (!fields(input, ...operations[op])) throw new SearchError("InvalidRequest");
      const prototype = Object.getPrototypeOf(input);
      if (prototype !== Object.prototype && prototype !== null) throw new SearchError("InvalidRequest");
      const request = Object.defineProperties({ v: 1, op }, Object.getOwnPropertyDescriptors(input));
      reply = engine.run(request);
      if (!reply.ok && reply.code === "LimitExceeded" && fields(reply.details)) {
        const limit = 8 * 1024 * 1024;
        const observed = new TextEncoder().encode(canonical(request)).length;
        if (observed > limit) throw new SearchError(reply.code, { reason: "frameBytes", observed, limit });
      }
    } catch (cause) {
      if (cause instanceof TypeError) throw new SearchError("InvalidRequest", {}, { cause });
      throw cause;
    }
    if (!reply.ok) throw refusal(reply.code, reply.details);
    return reply.value;
  }

  function genesis(op: "init" | "fork", input: { ctx: Ctx } | StateInput) {
    const value = call(op, input);
    check(fields(value, "state") && snapshot(value.state) && value.state.tx === "0");
    return { state: value.state };
  }

  function mutate(op: "apply" | "transition", input: MutationInput): Mutation {
    const value = call(op, input);
    check(fields(value, "state", "diff") && snapshot(value.state) && mutationDiff(value.diff) &&
      input.state.tx === input.baseTx && value.diff.baseTx === input.baseTx && value.diff.tx === value.state.tx);
    return { state: value.state, diff: value.diff };
  }

  return {
    info: () => info as SearchInfo,
    fromRows,
    toRows,
    init: (input: { ctx: Ctx }) => genesis("init", input),
    validate(input: StateInput) {
      const value = call("validate", input);
      check(fields(value, "tx") && tx(value.tx) && value.tx === input.state.tx);
      return { tx: value.tx };
    },
    fork: (input: StateInput) => genesis("fork", input),
    apply: (input: MutationInput & { edits: readonly Edit[] }) => mutate("apply", input),
    transition: (input: MutationInput & { target: Snapshot }) => mutate("transition", input),
    query(input: StateInput & { query: Query }): QueryResult {
      const value = call("query", input);
      check(queryResult(value) && value.tx === input.state.tx &&
        value.hits.length === Math.min(input.query.limit ?? 20, Math.max(0, value.total - (input.query.offset ?? 0))));
      const { maxHighlights, maxHighlightsPerDoc, highlightOffset } = input.query;
      if (value.highlightsOmitted || maxHighlights !== undefined || maxHighlightsPerDoc !== undefined || highlightOffset !== undefined) {
        let remaining = maxHighlights ?? 1024;
        for (const { highlights, highlightsOmitted = 0 } of value.hits) {
          const available = Math.max(0, highlights.length + highlightsOmitted - (highlightOffset ?? 0));
          check(highlights.length === Math.min(available, remaining, maxHighlightsPerDoc ?? 32));
          remaining -= highlights.length;
        }
      }
      const facets = new Set(input.query.facets);
      check(value.facets.length === facets.size && value.facets.every(({ name }) => facets.has(name)));
      return value;
    },
  };
}

export type SearchClient = ReturnType<typeof createSearch>;
