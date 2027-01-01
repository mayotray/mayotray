import { bindStore, createDurableHost } from "@mayotray/host";
import type { Ctx, DurableHostOptions, Tx } from "@mayotray/host";
import { createPipeline, PipelineError } from "./pipeline.js";
import type { ImpactTarget, TraceTarget } from "./pipeline.js";
import { engineId, mutationDiff } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type { Edit, MutationDiff, PipelineOptions, Snapshot } from "./types.js";

type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, never>;
export type DurableKitOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };
export type DurablePipelineOptions = PipelineOptions & { store: DurableKitOptions };
type Read = { at?: Tx };

export function createPipelineKit(options: PipelineOptions) {
  const pipeline = createPipeline(options);
  return {
    ...pipeline,
    init({ ctx, names = [] }: { ctx: Ctx; names?: never[] }) {
      if (!Array.isArray(names) || names.length) throw new PipelineError("InvalidRequest");
      return pipeline.init({ ctx });
    },
    toRows,
    fromRows,
    validateDiff: mutationDiff,
  };
}

export function createDurablePipeline(options: DurablePipelineOptions): DurablePipeline {
  return openDurablePipeline(options);
}

function openDurablePipeline({ wasm, store }: DurablePipelineOptions) {
  const kit = createPipelineKit({ wasm });
  const { build = "@mayotray/pipeline@0.3.0", ...config } = bindStore(store);
  const host = createDurableHost<Snapshot, Edit, MutationDiff, never>({ ...config, engine: engineId, tier: "full", build, kit });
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
    async trace(input: Read & { target: TraceTarget }) {
      return kit.trace({ state: await stateAt(input), target: input.target });
    },
    async impact(input: Read & { target: ImpactTarget }) {
      return kit.impact({ state: await stateAt(input), target: input.target });
    },
    async preview(input: Read & { ctx: Ctx; edits: readonly Edit[] }) {
      return kit.preview({ state: await stateAt(input), ctx: input.ctx, edits: input.edits });
    },
  };
}

export interface DurablePipeline extends ReturnType<typeof openDurablePipeline> {}
