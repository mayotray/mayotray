import { bindStore, createDurableHost } from "@mayotray/host";
import type { DurableHostOptions } from "@mayotray/host";
import { createGraph } from "./kit.js";
import { engineId } from "./protocol.js";
import type { EdgeFilter, Edit, ImpactQuery, MutationDiff, ShortestPathQuery, Snapshot, TraversalQuery, Tx, WasmSource } from "./types.js";

type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, never>;
export type DurableKitOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };

type At<Q> = Q & { at?: Tx };

export function createDurableGraph({ wasm, store }: { wasm: WasmSource; store: DurableKitOptions }) {
  const kit = createGraph({ wasm });
  const host = createDurableHost({
    ...bindStore(store),
    build: store.build ?? "@mayotray/graph@0.4.0",
    engine: engineId,
    tier: "core",
    kit,
  });
  const readAt = (at: Tx | undefined) => host.read(at === undefined ? {} : { at });
  return {
    ...host,
    info: kit.info,
    kit,
    snapshot: host.read,
    async bfs({ at, ...query }: At<TraversalQuery>) {
      return kit.bfs({ ...query, state: (await readAt(at)).state });
    },
    async dfs({ at, ...query }: At<TraversalQuery>) {
      return kit.dfs({ ...query, state: (await readAt(at)).state });
    },
    async kHopNeighborhood({ at, ...query }: At<TraversalQuery>) {
      return kit.kHopNeighborhood({ ...query, state: (await readAt(at)).state });
    },
    async topologicalSort({ at, ...query }: At<EdgeFilter> = {}) {
      return kit.topologicalSort({ ...query, state: (await readAt(at)).state });
    },
    async stronglyConnectedComponents({ at, ...query }: At<EdgeFilter> = {}) {
      return kit.stronglyConnectedComponents({ ...query, state: (await readAt(at)).state });
    },
    async shortestPath({ at, ...query }: At<ShortestPathQuery>) {
      return kit.shortestPath({ ...query, state: (await readAt(at)).state });
    },
    async blastRadius({ at, ...query }: At<ImpactQuery>) {
      return kit.blastRadius({ ...query, state: (await readAt(at)).state });
    },
    async upstreamLineage({ at, ...query }: At<ImpactQuery>) {
      return kit.upstreamLineage({ ...query, state: (await readAt(at)).state });
    },
  };
}

export type DurableGraph = ReturnType<typeof createDurableGraph>;
