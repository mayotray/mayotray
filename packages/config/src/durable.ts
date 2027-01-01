import { bindStore, createDurableHost } from "@mayotray/host";
import type { Ctx, DurableHostOptions, Tx } from "@mayotray/host";
import { ConfigError } from "./engine.js";
import { engineId, mutationDiff, tx } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import { createConfig } from "./config.js";
import type { Edit, MutationDiff, ConfigOptions, Scalar, Snapshot } from "./types.js";

type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, never>;
export type DurableKitOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };
export type DurableConfigOptions = ConfigOptions & { store: DurableKitOptions };
type Read = { at?: Tx };

export function createConfigKit(options: ConfigOptions) {
  const config = createConfig(options);
  return {
    ...config,
    init({ ctx, names = [] }: { ctx: Ctx; names?: never[] }) {
      if (!Array.isArray(names) || names.length !== 0) throw new ConfigError("InvalidRequest");
      return config.init({ ctx });
    },
    toRows,
    fromRows,
    validateDiff: mutationDiff,
  };
}

export function createDurableConfig(options: DurableConfigOptions): DurableConfig {
  return openDurableConfig(options);
}

function openDurableConfig({ wasm, store }: DurableConfigOptions) {
  const kit = createConfigKit({ wasm });
  const { build = "@mayotray/config@0.3.0", ...config } = bindStore(store);
  const host = createDurableHost<Snapshot, Edit, MutationDiff, never>({ ...config, engine: engineId, tier: "full", build, kit });
  const stateAt = async (input: Read) => (await host.read(input)).state;
  return {
    ...host,
    kit,
    info: kit.info,
    snapshot: host.read,
    async resolveEnumMember({ enumId, member, ...read }: Read & { enumId: string; member: string }) {
      return kit.resolveEnumMember({ state: await stateAt(read), enumId, member });
    },
    async exportValue({ selector, fallback, ...read }: Read & { selector: string; fallback?: Scalar }) {
      return kit.exportValue({ state: await stateAt(read), selector, ...(fallback && { fallback }) });
    },
    async diffRevisions({ before, after }: { before: Tx; after: Tx }) {
      if (!tx(before) || !tx(after)) throw new ConfigError("InvalidRequest");
      const [left, right] = await Promise.all([stateAt({ at: before }), stateAt({ at: after })]);
      return kit.diffRevisions({ before: left, after: right });
    },
    async inspect(input: Read = {}) {
      return kit.inspect({ state: await stateAt(input) });
    },
    async audit(input: Read = {}) {
      return kit.audit({ state: await stateAt(input) });
    },
    async trace({ key, ...read }: Read & { key: string }) {
      return kit.trace({ state: await stateAt(read), key });
    },
    async impact({ edits, ...read }: Read & { edits: readonly Edit[] }) {
      return kit.impact({ state: await stateAt(read), edits });
    },
    async preview({ ctx, edits, ...read }: Read & { ctx: Ctx; edits: readonly Edit[] }) {
      return kit.preview({ state: await stateAt(read), ctx, edits });
    },
  };
}

export interface DurableConfig extends ReturnType<typeof openDurableConfig> {}
