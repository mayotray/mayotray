import { bindStore, createDurableHost } from "@mayotray/host";
import type { DurableHostOptions, Tx } from "@mayotray/host";
import { engineId, mutationDiff } from "./protocol.js";
import { createSearch, SearchError } from "./search.js";
import type { Edit, MutationDiff, Query, Snapshot, WasmSource } from "./types.js";

type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, never>;
export type DurableKitOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };
export type DurableSearchOptions = { wasm: WasmSource; store: DurableKitOptions };

export function createDurableSearch({ wasm, store }: DurableSearchOptions) {
  const search = createSearch({ wasm });
  const { build = "@mayotray/search@0.3.0", ...config } = bindStore(store);
  const kit: HostOptions["kit"] = {
    init({ ctx, names }) {
      if (names.length !== 0) throw new SearchError("InvalidRequest");
      return search.init({ ctx });
    },
    validate: search.validate,
    apply: search.apply,
    transition: search.transition,
    fork: search.fork,
    toRows: search.toRows,
    fromRows: search.fromRows,
    validateDiff: mutationDiff,
  };
  const host = createDurableHost({ ...config, engine: engineId, tier: "full", build, kit });
  return {
    ...host,
    snapshot: host.read,
    info: search.info,
    kit: search,
    async query({ query, at }: { query: Query; at?: Tx }) {
      const { state } = await host.read(at === undefined ? {} : { at });
      return search.query({ state, query });
    },
  };
}

export type DurableSearch = ReturnType<typeof createDurableSearch>;
