import { bindStore, createDurableHost, type DurableHostOptions, type Tx } from "@mayotray/host";
import { createMarkdown, MarkdownError } from "./markdown.js";
import { diff, engineId } from "./protocol.js";
import type { Edit, MutationDiff, Snapshot, StateInput, WasmSource } from "./types.js";

type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, never>;
export type DurableKitOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };
export type DurableMarkdownOptions = { wasm: WasmSource; store: DurableKitOptions };

export function createDurableMarkdown({ wasm, store }: DurableMarkdownOptions) {
  const client = createMarkdown({ wasm });
  const { build = "@mayotray/markdown@0.3.0", ...config } = bindStore(store);
  const kit: HostOptions["kit"] = {
    init({ ctx, names }) {
      if (names.length) throw new MarkdownError("InvalidRequest");
      return client.init({ ctx });
    },
    validate: client.validate,
    apply: client.apply,
    transition: client.transition,
    fork: client.fork,
    toRows: client.toRows,
    fromRows: client.fromRows,
    validateDiff: diff,
  };
  const host = createDurableHost({ ...config, build, engine: engineId, tier: "full", kit });
  const projection = <T>(project: (input: StateInput) => T) => async (input: { at?: Tx } = {}) => {
    const { state } = await host.read(input);
    return project({ state });
  };
  return {
    ...host,
    snapshot: host.read,
    info: client.info,
    kit: client,
    parse: projection(client.parse),
    ast: projection(client.ast),
    extract: projection(client.extract),
    renderHtml: projection(client.renderHtml),
    renderMarkdown: projection(client.renderMarkdown),
  };
}

export type DurableMarkdown = ReturnType<typeof createDurableMarkdown>;
