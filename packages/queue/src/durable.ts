import { bindStore, createDurableHost, type DurableHostOptions, type Tx } from "@mayotray/host";
import { createQueue } from "./queue.js";
import { ENGINE, type Dispatch, type Edit, type MutationDiff, type Snapshot, type WasmSource } from "./types.js";

type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, never>;
export type QueueStoreOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };
export type DurableQueueOptions = { wasm: WasmSource; store: QueueStoreOptions };

export function createDurableQueue({ wasm, store }: DurableQueueOptions) {
  const kit = createQueue({ wasm });
  const host = createDurableHost({
    ...bindStore(store),
    engine: ENGINE,
    tier: "core",
    build: store.build ?? "@mayotray/queue@0.4.0",
    kit,
  });
  const readAt = (at?: Tx) => host.read(at === undefined ? {} : { at });
  return {
    ...host,
    info: kit.info,
    kit,
    snapshot: host.read,
    async dispatch({ at, ...input }: Dispatch & { at?: Tx }) {
      return kit.dispatch({ ...input, state: (await readAt(at)).state });
    },
    async metrics({ at, ...input }: { asOfMs: number; at?: Tx }) {
      return kit.metrics({ ...input, state: (await readAt(at)).state });
    },
    async sla({ at, ...input }: { itemId: string; asOfMs: number; at?: Tx }) {
      return kit.sla({ ...input, state: (await readAt(at)).state });
    },
  };
}

export type DurableQueue = ReturnType<typeof createDurableQueue>;
