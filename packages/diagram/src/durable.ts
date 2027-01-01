import { bindStore, createDurableHost } from "@mayotray/host";
import type { DurableHostOptions } from "@mayotray/host";
import { createDiagram } from "./kit.js";
import { engineId } from "./protocol.js";
import type { Ctx, DiagramDiff, DiagramEdit, DiagramState, Tx, WasmSource } from "./types.js";

type HostOptions = DurableHostOptions<DiagramState, DiagramEdit, DiagramDiff, never>;
export type DurableKitOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };

export function createDurableDiagram({ wasm, store }: { wasm: WasmSource; store: DurableKitOptions }) {
  const kit = createDiagram({ wasm });
  const host = createDurableHost({
    ...bindStore(store),
    build: store.build ?? "@mayotray/diagram@0.3.0",
    engine: engineId,
    tier: "core",
    kit,
  });
  return {
    ...host,
    info: kit.info,
    kit,
    snapshot: host.read,
    async preview({ at, baseTx, ctx, edits }: { at?: Tx; baseTx: Tx; ctx: Ctx; edits: readonly DiagramEdit[] }) {
      const { state } = await host.read(at === undefined ? {} : { at });
      return kit.preview({ state, baseTx, ctx, edits });
    },
  };
}

export type DurableDiagram = ReturnType<typeof createDurableDiagram>;
