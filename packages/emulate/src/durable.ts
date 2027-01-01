import { bindStore, createDurableHost } from "@mayotray/host";
import type { Ctx, DurableHostOptions, Tx } from "@mayotray/host";
import { createEmulate, EmulateError } from "./emulate.js";
import type { TraceInput } from "./emulate.js";
import { engineId, fields, mutationDiff } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type { Blueprint, Edit, EmulateOptions, MutationDiff, Seed, Snapshot } from "./types.js";

export type WorldConfig = { blueprint: Blueprint; seed?: Seed };
type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, WorldConfig>;
export type DurableKitOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };
export type DurableEmulateOptions = EmulateOptions & { store: DurableKitOptions };
type Read = { at?: Tx };

export function createEmulateKit(options: EmulateOptions) {
  const client = createEmulate(options);
  return {
    ...client,
    init({ ctx, names = [] }: { ctx: Ctx; names?: readonly WorldConfig[] }) {
      if (!Array.isArray(names) || names.length > 1) throw new EmulateError("InvalidRequest");
      if (!names.length) return client.init({ ctx });
      const config = names[0];
      if (!fields(config, "blueprint") && !fields(config, "blueprint", "seed")) throw new EmulateError("InvalidRequest");
      return client.init({ ctx, ...config });
    },
    apply(input: Parameters<typeof client.apply>[0]) {
      const result = client.apply(input);
      if (result.diff.tx === result.diff.baseTx) throw new EmulateError("NoChange", { response: result.response });
      return result;
    },
    toRows,
    fromRows,
    validateDiff: mutationDiff,
  };
}

export function createDurableEmulate(options: DurableEmulateOptions): DurableEmulate {
  return openDurableEmulate(options);
}

function openDurableEmulate({ wasm, store }: DurableEmulateOptions) {
  const kit = createEmulateKit({ wasm });
  const { build = "@mayotray/emulate@0.3.0", ...config } = bindStore(store);
  const host = createDurableHost<Snapshot, Edit, MutationDiff, WorldConfig>({ ...config, engine: engineId, tier: "full", build, kit });
  const stateAt = async (input: Read) => (await host.read(input)).state;
  return {
    ...host,
    kit,
    info: kit.info,
    snapshot: host.read,
    async inspect(input: Read = {}) {
      return kit.inspect({ state: await stateAt(input) });
    },
    async audit(input: Read = {}) {
      return kit.audit({ state: await stateAt(input) });
    },
    async trace(input: Read & TraceInput) {
      const state = await stateAt(input);
      return "target" in input ? kit.trace({ state, target: input.target }) : kit.trace({ state, ctx: input.ctx, edit: input.edit });
    },
    async impact(input: Read & { target: string }) {
      return kit.impact({ state: await stateAt(input), target: input.target });
    },
    async preview(input: Read & { ctx: Ctx; edits: readonly Edit[] }) {
      return kit.preview({ state: await stateAt(input), ctx: input.ctx, edits: input.edits });
    },
  };
}

export interface DurableEmulate extends ReturnType<typeof openDurableEmulate> {}
