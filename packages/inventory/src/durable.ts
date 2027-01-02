import { bindStore, createDurableHost, HostError } from "@mayotray/host";
import type { AuthorizationContext, DurableHostOptions, Tx } from "@mayotray/host";
import { createInventory } from "./inventory.js";
import { diff, engineId } from "./protocol.js";
import type { CheckpointOptions, Command, I64, MutationDiff, Snapshot, StockKey, WasmSource } from "./types.js";

type HostOptions = DurableHostOptions<Snapshot, Command, MutationDiff, never>;
export type DurableKitOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };
export type DurableInventoryOptions = { wasm: WasmSource; store: DurableKitOptions };

export function createDurableInventory({ wasm, store }: DurableInventoryOptions) {
  const inventory = createInventory({ wasm });
  const { build = "@mayotray/inventory@0.4.0", ...config } = bindStore(store);
  const kit: HostOptions["kit"] = {
    init({ ctx, names }) {
      if (names.length !== 0) throw new HostError("InvalidRequest");
      return inventory.init({ ctx });
    },
    validate: inventory.validate,
    validateDiff: diff,
    editOp: edit => edit.action,
    apply: inventory.apply,
    transition: inventory.transition,
    fork: inventory.fork,
    toRows: inventory.toRows,
    fromRows: inventory.fromRows,
  };
  const host = createDurableHost({ ...config, build, engine: engineId, tier: "full", kit });
  const readAt = async (at: Tx | undefined) => (await host.read(at === undefined ? {} : { at })).state;
  return {
    ...host,
    snapshot: host.read,
    info: inventory.info,
    kit: inventory,
    async checkpoint({ archive, ...input }: Omit<Parameters<typeof host.apply>[0], "edits"> & CheckpointOptions,
      attribution?: AuthorizationContext) {
      if (!inventory.info().capabilities.includes("checkpoint")) throw new HostError("CapabilityNotInstalled");
      return host.apply({ ...input, edits: [{ action: "checkpoint", ...(archive === undefined ? {} : { archive }) }] },
        attribution);
    },
    async stock({ at, ...query }: StockKey & { at?: Tx }) {
      return inventory.stock({ ...query, state: await readAt(at) });
    },
    async explode({ at, ...query }: StockKey & { units: I64; at?: Tx }) {
      return inventory.explode({ ...query, state: await readAt(at) });
    },
    async checkReorders({ at }: { at?: Tx } = {}) {
      return inventory.checkReorders({ state: await readAt(at) });
    },
  };
}

export type DurableInventory = ReturnType<typeof createDurableInventory>;
