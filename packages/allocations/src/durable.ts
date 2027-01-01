import { bindStore, createDurableHost, HostError, type DurableHostOptions, type Tx } from "@mayotray/host";
import { createAllocations } from "./allocations.js";
import { diff, engineId } from "./protocol.js";
import type { Edit, MutationDiff, Snapshot, WasmSource } from "./types.js";

type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, never>;
export type DurableKitOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };
export type DurableAllocationsOptions = { wasm: WasmSource; store: DurableKitOptions };

export function createDurableAllocations({ wasm, store }: DurableAllocationsOptions) {
  const client = createAllocations({ wasm });
  const { build = "@mayotray/allocations@0.3.0", ...config } = bindStore(store);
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
    async getSchedule({ at, scheduleId }: { at?: Tx; scheduleId: string }) {
      return client.getSchedule({ state: await readAt(at), scheduleId });
    },
    async toLedgerPostings({ at, scheduleId, periodId }: { at?: Tx; scheduleId: string; periodId: string }) {
      return client.toLedgerPostings({ state: await readAt(at), scheduleId, periodId });
    },
  };
}

export type DurableAllocations = ReturnType<typeof createDurableAllocations>;
