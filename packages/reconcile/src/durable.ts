import { bindStore, createDurableHost, HostError, type DurableHostOptions, type Tx } from "@mayotray/host";
import { createReconcile } from "./reconcile.js";
import { diff, engineId } from "./protocol.js";
import type { Edit, MutationDiff, Period, Rule, Snapshot, WasmSource } from "./types.js";

type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, never>;
export type DurableKitOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };
export type DurableReconcileOptions = { wasm: WasmSource; store: DurableKitOptions };

export function createDurableReconcile({ wasm, store }: DurableReconcileOptions) {
  const client = createReconcile({ wasm });
  const { build = "@mayotray/reconcile@0.3.0", ...config } = bindStore(store);
  const kit: HostOptions["kit"] = {
    init({ ctx, names }) {
      if (names.length) throw new HostError("InvalidRequest");
      return client.init({ ctx });
    },
    validate: client.validate,
    apply: client.apply,
    transition: client.transition,
    fork: client.fork,
    toRows: client.toRows,
    fromRows: client.fromRows,
    validateDiff: diff,
  };
  const host = createDurableHost({ ...config, build, engine: engineId, tier: "full", kit });
  const readAt = async (at: Tx | undefined) => (await host.read(at === undefined ? {} : { at })).state;
  return {
    ...host,
    snapshot: host.read,
    info: client.info,
    kit: client,
    async proposeMatches({ at, rules }: { at?: Tx; rules: readonly Rule[] }) {
      return client.proposeMatches({ state: await readAt(at), rules });
    },
    async certificate({ at, period }: { at?: Tx; period: Period }) {
      return client.certificate({ state: await readAt(at), period });
    },
    async toLedgerPostings({ at }: { at?: Tx } = {}) {
      return client.toLedgerPostings({ state: await readAt(at) });
    },
  };
}

export type DurableReconcile = ReturnType<typeof createDurableReconcile>;
