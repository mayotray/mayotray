import { bindStore, createDurableHost } from "@mayotray/host";
import type { DurableHostOptions } from "@mayotray/host";
import { createVideo } from "./kit.js";
import { ENGINE } from "./types.js";
import type {
  AffectedRangesQuery, CurveSelector, Edit, MapTimeQuery, MutationDiff, Profile, SampleCurveQuery, Snapshot, Tx, WasmSource,
} from "./types.js";

type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, never>;
export type DurableKitOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };

export function createDurableVideo({ wasm, store }: { wasm: WasmSource; store: DurableKitOptions }) {
  const kit = createVideo({ wasm });
  const host = createDurableHost({
    ...bindStore(store),
    build: store.build ?? "@mayotray/video@0.4.0",
    engine: ENGINE,
    tier: "core",
    kit,
  });
  const readAt = (at: Tx | undefined) => host.read(at === undefined ? {} : { at });
  return {
    ...host,
    info: kit.info,
    kit,
    snapshot: host.read,
    async mapTime({ tx, ...query }: MapTimeQuery & { tx?: Tx }) {
      return kit.mapTime({ ...query, state: (await readAt(tx)).state });
    },
    async sampleCurve({ tx, ...query }: SampleCurveQuery & { tx?: Tx }) {
      return kit.sampleCurve({ ...query, state: (await readAt(tx)).state });
    },
    async prepareCurve({ tx, ...query }: CurveSelector & { tx?: Tx }) {
      return kit.prepareCurve({ ...query, state: (await readAt(tx)).state });
    },
    async affectedRanges({ at, ...query }: AffectedRangesQuery & { at?: Tx }) {
      return kit.affectedRanges({ ...query, state: (await readAt(at)).state });
    },
    async compile({ at, profile }: { profile: Profile; at?: Tx }) {
      return kit.compile({ profile, state: (await readAt(at)).state });
    },
  };
}

export type DurableVideo = ReturnType<typeof createDurableVideo>;
