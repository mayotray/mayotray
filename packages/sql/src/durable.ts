import { bindStore, createDurableHost } from "@mayotray/host";
import type { DurableHostOptions, Tx } from "@mayotray/host";
import { engineId } from "./protocol.js";
import { createSql, SqlError } from "./sql.js";
import type { Cell, Edit, MutationDiff, Snapshot, WasmSource } from "./types.js";

type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, never>;
export type DurableKitOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };
export type DurableSqlOptions = { wasm: WasmSource; store: DurableKitOptions };
type ReadInput = { sql: string; at?: Tx; params?: readonly Cell[] };

export function createDurableSql({ wasm, store }: DurableSqlOptions) {
  const client = createSql({ wasm });
  const { build = "@mayotray/sql@0.4.0", ...config } = bindStore(store);
  const kit: HostOptions["kit"] = {
    ...client,
    init({ ctx, names }) {
      if (names.length !== 0) throw new SqlError("InvalidRequest");
      return client.init({ ctx });
    },
  };
  const host = createDurableHost({ ...config, engine: engineId, tier: "full", build, kit });
  return {
    ...host,
    snapshot: host.read,
    info: client.info,
    kit: client,
    async query({ sql, at, params }: ReadInput) {
      const { state } = await host.read(at === undefined ? {} : { at });
      return client.query({ state, sql, params: params ?? [] });
    },
    async explain({ sql, at, params }: ReadInput) {
      const { state } = await host.read(at === undefined ? {} : { at });
      return client.explain({ state, sql, params: params ?? [] });
    },
  };
}

export type DurableSql = ReturnType<typeof createDurableSql>;
