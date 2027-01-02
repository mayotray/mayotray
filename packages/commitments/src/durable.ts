import { bindStore, createDurableHost, HostError, type DurableHostOptions, type Tx } from "@mayotray/host";
import { createCommitments } from "./commitments.js";
import { diff, engineId } from "./protocol.js";
import type { PositionsQuery, Edit, StandingQuery, MutationDiff, MovementQuery, Snapshot, WasmSource } from "./types.js";

type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, never>;
export type DurableKitOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };
export type DurableCommitmentsOptions = { wasm: WasmSource; store: DurableKitOptions };
type At = { at?: Tx };

export function createDurableCommitments({ wasm, store }: DurableCommitmentsOptions) {
  const kit = createCommitments({ wasm });
  const { build = "@mayotray/commitments@0.4.0", ...config } = bindStore(store);
  const adapter: HostOptions["kit"] = {
    init({ ctx, names }) {
      if (names.length) throw new HostError("InvalidRequest");
      return kit.init({ ctx });
    },
    validate: kit.validate,
    validateDiff: diff,
    editOp: edit => edit.action,
    apply: kit.apply,
    transition: kit.transition,
    fork: kit.fork,
    toRows: kit.toRows,
    fromRows: kit.fromRows,
  };
  const host = createDurableHost({ ...config, build, engine: engineId, tier: "full", kit: adapter });
  const readAt = async (at: Tx | undefined) => (await host.read(at === undefined ? {} : { at })).state;
  return {
    ...host, snapshot: host.read, info: kit.info, kit,
    async positions({ at, ...query }: PositionsQuery & At) {
      return kit.positions({ ...query, state: await readAt(at) });
    },
    async standing({ at, ...query }: StandingQuery & At) {
      return kit.standing({ ...query, state: await readAt(at) });
    },
    async exposure({ at }: At = {}) {
      return kit.exposure({ state: await readAt(at) });
    },
    async toLedgerMovements({ at, ...query }: MovementQuery & At) {
      return kit.toLedgerMovements({ ...query, state: await readAt(at) });
    },
  };
}

export type DurableCommitments = ReturnType<typeof createDurableCommitments>;
