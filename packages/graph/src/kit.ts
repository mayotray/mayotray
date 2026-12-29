import { canonical, HostError, loadEngine } from "@mayotray/host";
import type { Ctx, EngineInfo, Kit, Tx } from "@mayotray/host";
import { check, components, fields, lineage, mutationDiff, nodeOrder, snapshot, tx, visits, weightedPath } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type {
  EdgeFilter, Edit, ImpactQuery, Lineage, Mutation, MutationDiff, ShortestPathQuery, Snapshot, TraversalQuery,
  Visit, WasmSource, WeightedPath,
} from "./types.js";

export const graphWasmUrl = (() => {
  try { return new URL("./wasm/graph.wasm", import.meta.url); } catch { return undefined; }
})();
export type GraphInfo = EngineInfo & { kit: "mayotray.graph"; schema: 1 };

type State = { state: Snapshot };
type Query<Q> = State & Q;
type MutationInput = State & { baseTx: Tx; ctx: Ctx };

export interface GraphKit extends Kit<Snapshot, Edit, MutationDiff, never> {
  info(): GraphInfo;
  init(input: { ctx: Ctx; names?: never[] }): { state: Snapshot };
  apply(input: MutationInput & { edits: readonly Edit[] }): Mutation;
  bfs(input: Query<TraversalQuery>): Visit[];
  dfs(input: Query<TraversalQuery>): Visit[];
  kHopNeighborhood(input: Query<TraversalQuery>): Visit[];
  topologicalSort(input: Query<EdgeFilter>): string[];
  stronglyConnectedComponents(input: Query<EdgeFilter>): string[][];
  shortestPath(input: Query<ShortestPathQuery>): WeightedPath | null;
  blastRadius(input: Query<ImpactQuery>): Visit[];
  upstreamLineage(input: Query<ImpactQuery>): Lineage;
}

const simpleRefusals = [
  "InvalidRequest", "InvalidContext", "UnsupportedVersion", "EngineMismatch", "CycleDetected", "LimitExceeded",
] as const;
const recordRefusals = ["UnknownNode", "DuplicateNode", "UnknownEdge", "DuplicateEdge", "ConstraintViolation", "NegativeWeight"] as const;
export type GraphErrorCode = typeof simpleRefusals[number] | typeof recordRefusals[number] | "Conflict";
export type GraphErrorDetails = {
  readonly headTx?: Tx;
  readonly id?: string;
  readonly reason?: "identifierBytes" | "maxDepth" | "pathItems" | "replyBytes";
  readonly observed?: number;
  readonly limit?: number;
};

export class GraphError extends HostError {
  constructor(override readonly code: GraphErrorCode, override readonly details: GraphErrorDetails = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "GraphError";
  }
}

function refusal(code: string, details: Record<string, unknown>): GraphError {
  if (code === "Conflict") check(fields(details, "headTx") && tx(details.headTx));
  else if (code === "LimitExceeded" && fields(details, "reason", "observed", "limit")) {
    check((details.reason === "maxDepth" || details.reason === "pathItems" || details.reason === "identifierBytes" ||
      details.reason === "replyBytes") && typeof details.limit === "number" && Number.isSafeInteger(details.limit) &&
      details.limit > 0 && typeof details.observed === "number" && Number.isSafeInteger(details.observed) &&
      details.observed > details.limit);
  } else if (recordRefusals.some(candidate => candidate === code)) check(fields(details, "id") && typeof details.id === "string");
  else check(simpleRefusals.some(candidate => candidate === code) && fields(details));
  return new GraphError(code as GraphErrorCode, details);
}

const capabilities = [
  "apply", "bfs", "blastRadius", "dfs", "fork", "init", "kHopNeighborhood", "shortestPath", "stronglyConnectedComponents",
  "topologicalSort", "transition", "upstreamLineage", "validate",
];

export function createGraph({ wasm }: { wasm: WasmSource }): GraphKit {
  const engine = loadEngine(wasm, { kit: "mayotray.graph" });
  const { info } = engine;
  check(capabilities.every(op => info.capabilities.includes(op)));

  function call(op: string, input: object): unknown {
    if (input === null || typeof input !== "object" || Array.isArray(input) ||
      Object.hasOwn(input, "op") || Object.hasOwn(input, "v")) throw new GraphError("InvalidRequest");
    let reply;
    try {
      const request = Object.defineProperties({ v: 1, op }, Object.getOwnPropertyDescriptors(input));
      reply = engine.run(request);
    } catch (error) {
      if (error instanceof TypeError) throw new GraphError("InvalidRequest", {}, { cause: error });
      throw error;
    }
    if (!reply.ok) throw refusal(reply.code, reply.details);
    return reply.value;
  }

  function result<T>(op: string, input: object, guard: (value: unknown) => value is T): T {
    const value = call(op, input);
    check(guard(value));
    return value;
  }

  function genesis(op: "init" | "fork", input: { ctx: Ctx } | State) {
    const value = call(op, input);
    check(fields(value, "state") && snapshot(value.state) && value.state.tx === "0" &&
      canonical(value.state.ctx) === canonical("state" in input ? input.state.ctx : input.ctx));
    return { state: value.state };
  }

  function mutate(op: "apply" | "transition", input: MutationInput): Mutation {
    const value = call(op, input);
    check(fields(value, "state", "diff") && snapshot(value.state) && mutationDiff(value.diff) &&
      input.state.tx === input.baseTx && value.diff.baseTx === input.baseTx && value.diff.tx === value.state.tx &&
      BigInt(value.state.tx) === BigInt(input.baseTx) + 1n && canonical(value.state.ctx) === canonical(input.ctx));
    return { state: value.state, diff: value.diff };
  }

  return {
    info: () => info as GraphInfo,
    init({ ctx, names }) {
      if (names !== undefined && (!Array.isArray(names) || names.length !== 0)) throw new GraphError("InvalidRequest");
      return genesis("init", { ctx });
    },
    validate(input) {
      const value = call("validate", input);
      check(fields(value, "tx") && tx(value.tx) && value.tx === input.state.tx);
      return { tx: value.tx };
    },
    apply: input => mutate("apply", input),
    transition: input => mutate("transition", input),
    fork: input => genesis("fork", input),
    bfs: input => result("bfs", input, visits),
    dfs: input => result("dfs", input, visits),
    kHopNeighborhood: input => result("kHopNeighborhood", input, visits),
    topologicalSort: input => result("topologicalSort", input, nodeOrder),
    stronglyConnectedComponents: input => result("stronglyConnectedComponents", input, components),
    shortestPath: input => result("shortestPath", input, weightedPath),
    blastRadius: input => result("blastRadius", input, visits),
    upstreamLineage: input => result("upstreamLineage", input, lineage),
    toRows,
    fromRows,
    validateDiff: mutationDiff,
  };
}
