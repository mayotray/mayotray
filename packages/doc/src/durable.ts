import { bindStore, canonical, createDurableHost, parseCanonical } from "@mayotray/host";
import type { AuthorizationContext, DurableHostOptions, Tx } from "@mayotray/host";
import { createDoc } from "./doc.js";
import { DocError } from "./engine.js";
import { engineId, mutationDiff, tx } from "./protocol.js";
import type { Edit, MutationDiff, Snapshot, WasmSource } from "./types.js";

type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, never>;
export type DurableKitOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };
export type DurableDocOptions = { wasm: WasmSource; store: DurableKitOptions };

export function createDurableDoc({ wasm, store }: DurableDocOptions) {
  const doc = createDoc({ wasm });
  const { build = "@mayotray/doc@0.4.0", ...config } = bindStore(store);
  const kit: HostOptions["kit"] = {
    init({ ctx, names }) {
      if (names.length !== 0) throw new DocError("InvalidRequest");
      return doc.init({ ctx });
    },
    validate: doc.validate,
    apply: doc.apply,
    transition: doc.transition,
    fork: doc.fork,
    toRows: doc.toRows,
    fromRows: doc.fromRows,
    validateDiff: mutationDiff,
  };
  const host = createDurableHost({ ...config, engine: engineId, tier: "full", build, kit });
  return {
    ...host,
    async apply(input: Parameters<typeof host.apply>[0], attribution?: AuthorizationContext) {
      let request: typeof input;
      try {
        request = parseCanonical(canonical(input)) as typeof input;
      } catch (cause) {
        throw new DocError("InvalidRequest", {}, { cause });
      }
      if (Array.isArray(request?.edits) && request.edits.some(edit =>
        edit && typeof edit === "object" && "actor" in edit && edit.actor !== config.actor)) {
        throw new DocError("InvalidRequest");
      }
      return host.apply(request, attribution);
    },
    snapshot: host.read,
    info: doc.info,
    kit: doc,
    async renderMarkdown(input: { at?: Tx } = {}) {
      const { state } = await host.read(input);
      return doc.renderMarkdown({ state });
    },
    async renderResolvedAst(input: { at?: Tx } = {}) {
      const { state } = await host.read(input);
      return doc.renderResolvedAst({ state });
    },
    async diffRevisions({ before, after }: { before: Tx; after: Tx }) {
      if (!tx(before) || !tx(after)) throw new DocError("InvalidRequest");
      const [left, right] = await Promise.all([host.read({ at: before }), host.read({ at: after })]);
      return doc.diffRevisions({ before: left.state, after: right.state });
    },
    async findings(input: { at?: Tx } = {}) {
      const { state } = await host.read(input);
      return doc.findings({ state });
    },
  };
}

export type DurableDoc = ReturnType<typeof createDurableDoc>;
