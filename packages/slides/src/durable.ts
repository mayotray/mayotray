import { bindStore, createDurableHost } from "@mayotray/host";
import type { Ctx, DurableHostOptions, Tx } from "@mayotray/host";
import { SlidesError } from "./engine.js";
import { engineId, mutationDiff, tx } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import { createSlides } from "./slides.js";
import type { DiagnosticPreview, Edit, MutationDiff, Preview, SlidesOptions, SlidesSelectorKey, Snapshot } from "./types.js";

type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, never>;
export type DurableKitOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };
export type DurableSlidesOptions = SlidesOptions & { store: DurableKitOptions };
type Read = { at?: Tx };
type Draft = Read & { ctx: Ctx; edits: readonly Edit[] };

export function createSlidesKit(options: SlidesOptions) {
  const slides = createSlides(options);
  return {
    ...slides,
    init({ ctx, names = [] }: { ctx: Ctx; names?: never[] }) {
      if (!Array.isArray(names) || names.length !== 0) throw new SlidesError("InvalidRequest");
      return slides.init({ ctx });
    },
    toRows,
    fromRows,
    validateDiff: mutationDiff,
  };
}

export function createDurableSlides(options: DurableSlidesOptions): DurableSlides {
  return openDurableSlides(options);
}

function openDurableSlides({ wasm, store }: DurableSlidesOptions) {
  const kit = createSlidesKit({ wasm });
  const { build = "@mayotray/slides@0.4.0", ...config } = bindStore(store);
  const host = createDurableHost<Snapshot, Edit, MutationDiff, never>({ ...config, engine: engineId, tier: "full", build, kit });
  const stateAt = async (input: Read) => (await host.read(input)).state;
  function preview(input: Draft & { diagnostics: true }): Promise<DiagnosticPreview>;
  function preview(input: Draft): Promise<Preview>;
  async function preview(input: Draft & { diagnostics?: true }): Promise<Preview | DiagnosticPreview> {
    const draft = { state: await stateAt(input), ctx: input.ctx, edits: input.edits };
    return input.diagnostics === undefined ? kit.preview(draft) : kit.preview({ ...draft, diagnostics: input.diagnostics });
  }
  return {
    ...host,
    kit,
    info: kit.info,
    snapshot: host.read,
    async renderSlideSvg(input: Read & { slideId: string }) {
      return kit.renderSlideSvg({ state: await stateAt(input), slideId: input.slideId });
    },
    async renderDeckSvg(input: Read = {}) {
      return kit.renderDeckSvg({ state: await stateAt(input) });
    },
    async diffRevisions({ before, after }: { before: Tx; after: Tx }) {
      if (!tx(before) || !tx(after)) throw new SlidesError("InvalidRequest");
      const [left, right] = await Promise.all([stateAt({ at: before }), stateAt({ at: after })]);
      return kit.diffRevisions({ before: left, after: right });
    },
    async inspect(input: Read = {}) {
      return kit.inspect({ state: await stateAt(input) });
    },
    async audit(input: Read = {}) {
      return kit.audit({ state: await stateAt(input) });
    },
    async findings(input: Read = {}) {
      return kit.findings({ state: await stateAt(input) });
    },
    async trace(input: Read & { target: SlidesSelectorKey }) {
      return kit.trace({ state: await stateAt(input), target: input.target });
    },
    async impact(input: Read & { target: SlidesSelectorKey }) {
      return kit.impact({ state: await stateAt(input), target: input.target });
    },
    preview,
  };
}

export interface DurableSlides extends ReturnType<typeof openDurableSlides> {}
