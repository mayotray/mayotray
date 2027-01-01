import { bindStore, createDurableHost, type DurableHostOptions, type Tx } from "@mayotray/host";
import { createSchedule } from "./schedule.js";
import { ENGINE, type Delay, type Edit, type MutationDiff, type Outage, type Snapshot, type WasmSource } from "./types.js";

type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, never>;
export type ScheduleStoreOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };
export type DurableScheduleOptions = { wasm: WasmSource; store: ScheduleStoreOptions };

export function createDurableSchedule({ wasm, store }: DurableScheduleOptions) {
  const kit = createSchedule({ wasm });
  const host = createDurableHost({
    ...bindStore(store),
    engine: ENGINE,
    tier: "core",
    build: store.build ?? "@mayotray/schedule@0.3.0",
    kit,
  });
  const readAt = (at?: Tx) => host.read(at === undefined ? {} : { at });
  return {
    ...host,
    info: kit.info,
    kit,
    snapshot: host.read,
    async solve(input?: { at?: Tx }) {
      return kit.solve({ state: (await host.read(input)).state });
    },
    async whatIfDelay({ at, ...input }: Delay & { at?: Tx }) {
      return kit.whatIfDelay({ ...input, state: (await readAt(at)).state });
    },
    async whatIfOutage({ at, ...input }: Outage & { at?: Tx }) {
      return kit.whatIfOutage({ ...input, state: (await readAt(at)).state });
    },
  };
}

export type DurableSchedule = ReturnType<typeof createDurableSchedule>;
