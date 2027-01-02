import { bindStore, createDurableHost, HostError, type DurableHostOptions, type Tx } from "@mayotray/host";
import { createRates } from "./rates.js";
import { diff, engineId } from "./protocol.js";
import type { Edit, MutationDiff, Quote, Snapshot, Tax, WasmSource } from "./types.js";

type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, never>;
export type DurableKitOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };
export type DurableRatesOptions = { wasm: WasmSource; store: DurableKitOptions };

export function createDurableRates({ wasm, store }: DurableRatesOptions) {
  const client = createRates({ wasm });
  const { build = "@mayotray/rates@0.4.0", ...config } = bindStore(store);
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
    validateDiff: (value, baseTx, tx) => diff(value) && value.baseTx === baseTx && value.tx === tx,
  };
  const host = createDurableHost({ ...config, build, engine: engineId, tier: "full", kit });
  const readAt = async (at: Tx | undefined) => (await host.read(at === undefined ? {} : { at })).state;
  return {
    ...host,
    snapshot: host.read,
    info: client.info,
    kit: client,
    async evaluateQuote({ at, ...input }: Quote & { at?: Tx }) {
      return client.evaluateQuote({ ...input, state: await readAt(at) });
    },
    async evaluateTax({ at, ...input }: Tax & { at?: Tx }) {
      return client.evaluateTax({ ...input, state: await readAt(at) });
    },
  };
}

export type DurableRates = ReturnType<typeof createDurableRates>;
