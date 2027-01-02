import { bindStore, createDurableHost, HostError } from "@mayotray/host";
import type { DurableHostOptions, Tx } from "@mayotray/host";
import { createLedger } from "./ledger.js";
import { diff, engineId } from "./protocol.js";
import { projectPatch } from "./rows.js";
import type { AccountQuery, AsOfQuery, Edit, IncomeQuery, MutationDiff, Snapshot, WasmSource } from "./types.js";

type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, never>;
export type DurableKitOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };
export type DurableLedgerOptions = { wasm: WasmSource; store: DurableKitOptions };

export function createDurableLedger({ wasm, store }: DurableLedgerOptions) {
  const ledger = createLedger({ wasm });
  const { build = "@mayotray/ledger@0.3.0", ...config } = bindStore(store);
  const kit: HostOptions["kit"] = {
    init({ ctx, names }) {
      if (names.length !== 0) throw new HostError("InvalidRequest");
      return ledger.init({ ctx });
    },
    validate: ledger.validate,
    apply: ledger.apply,
    transition: ledger.transition,
    fork: ledger.fork,
    toRows: ledger.toRows,
    fromRows: ledger.fromRows,
    projectPatch,
    validateDiff: diff,
  };
  const host = createDurableHost({ ...config, build, engine: engineId, tier: "full", kit });
  const readAt = async (at: Tx | undefined) => (await host.read(at === undefined ? {} : { at })).state;
  return {
    ...host,
    snapshot: host.read,
    info: ledger.info,
    kit: ledger,
    async trialBalance({ at, ...query }: AsOfQuery & { at?: Tx } = {}) {
      return ledger.trialBalance({ ...query, state: await readAt(at) });
    },
    async balanceSheet({ at, ...query }: AsOfQuery & { at?: Tx } = {}) {
      return ledger.balanceSheet({ ...query, state: await readAt(at) });
    },
    async incomeStatement({ at, ...query }: IncomeQuery & { at?: Tx }) {
      return ledger.incomeStatement({ ...query, state: await readAt(at) });
    },
    async accountLedger({ at, ...query }: AccountQuery & { at?: Tx }) {
      return ledger.accountLedger({ ...query, state: await readAt(at) });
    },
    async explainBalance({ at, ...query }: AccountQuery & { at?: Tx }) {
      return ledger.explainBalance({ ...query, state: await readAt(at) });
    },
  };
}

export type DurableLedger = ReturnType<typeof createDurableLedger>;
