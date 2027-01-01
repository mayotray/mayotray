import { bindStore, createDurableHost, type DurableHostOptions, type Tx } from "@mayotray/host";
import { createTimesheets, TimesheetsError } from "./timesheets.js";
import { ENGINE, type Edit, type LaborPolicy, type MutationDiff, type Period, type Snapshot, type WasmSource } from "./types.js";

type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, LaborPolicy>;
export type TimesheetsStoreOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };
export type DurableTimesheetsOptions = { wasm: WasmSource; store: TimesheetsStoreOptions };
type ReadPeriod = { at?: Tx; period?: Period };

export function createDurableTimesheets({ wasm, store }: DurableTimesheetsOptions) {
  const client = createTimesheets({ wasm });
  const kit: HostOptions["kit"] = {
    ...client,
    init({ ctx, names }) {
      if (names.length > 1) throw new TimesheetsError("InvalidRequest");
      return client.init(names.length ? { ctx, policy: names[0]! } : { ctx });
    },
  };
  const host = createDurableHost({
    ...bindStore(store), build: store.build ?? "@mayotray/timesheets@0.3.0", engine: ENGINE, tier: "core", kit,
  });
  const readAt = async (at: Tx | undefined) => (await host.read(at === undefined ? {} : { at })).state;
  return {
    ...host,
    snapshot: host.read,
    kit: client,
    info: client.info,
    async summarizePeriod({ at, ...input }: ReadPeriod = {}) {
      return client.summarizePeriod({ ...input, state: await readAt(at) });
    },
    async jobCostSummary({ at, ...input }: ReadPeriod = {}) {
      return client.jobCostSummary({ ...input, state: await readAt(at) });
    },
  };
}

export type DurableTimesheets = ReturnType<typeof createDurableTimesheets>;
