import { bindStore, createDurableHost, HostError, type DurableHostOptions, type Tx } from "@mayotray/host";
import { createTodos } from "./todos.js";
import { diff, engineId } from "./protocol.js";
import type { Edit, MutationDiff, Query, Snapshot, WasmSource } from "./types.js";

type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, never>;
export type TodosStoreOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };
export type DurableTodosOptions = { wasm: WasmSource; store: TodosStoreOptions };

export function createDurableTodos({ wasm, store }: DurableTodosOptions) {
  const client = createTodos({ wasm });
  const { build = "@mayotray/todos@0.4.0", ...config } = bindStore(store);
  const kit: HostOptions["kit"] = {
    ...client,
    init({ ctx, names }) {
      if (names.length) throw new HostError("InvalidRequest");
      return client.init({ ctx });
    },
    validateDiff: diff,
  };
  const host = createDurableHost({ ...config, build, engine: engineId, tier: "full", kit });
  const readAt = async (at: Tx | undefined) => (await host.read(at === undefined ? {} : { at })).state;
  return {
    ...host,
    snapshot: host.read,
    info: client.info,
    kit: client,
    async query({ at, ...filter }: Query & { at?: Tx } = {}) {
      return client.query({ ...filter, state: await readAt(at) });
    },
    async tree({ at, listId }: { at?: Tx; listId: string }) {
      return client.tree({ state: await readAt(at), listId });
    },
    async summary({ at, asOfMs }: { at?: Tx; asOfMs: string }) {
      return client.summary({ state: await readAt(at), asOfMs });
    },
  };
}

export type DurableTodos = ReturnType<typeof createDurableTodos>;
