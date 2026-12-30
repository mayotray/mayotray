import { resolveBuild } from "@mayotray/host";
import type { MutationDiff } from "@mayotray/slides";
import { createDurableSlides } from "@mayotray/slides";
import { TrayError } from "../error.js";
import { endpointOf, slotElement, slotKeyOf } from "../endpoints.js";
import { asDurable } from "../host.js";
import type { AdapterStore, EngineAdapter, OpenedEngine, WasmSource } from "../types.js";

function isDiff(value: unknown): value is MutationDiff {
  return value !== null && typeof value === "object" && "changedInputs" in value && "recomputedDependents" in value;
}

export function createSlidesAdapter(wasm: WasmSource): EngineAdapter {
  const compiled = resolveBuild(wasm);
  return {
    kind: "slides",
    open(doc, store: AdapterStore): OpenedEngine {
      const slides = createDurableSlides({
        wasm: compiled,
        store: {
          doc, storage: store.storage, actor: store.actor, brain: store.brain,
          authorize: store.authorize, sampleContext: store.sampleContext,
          requireBuild: store.requireBuild, build: store.build,
        },
      });
      return {
        kind: "slides",
        doc,
        host: asDurable(slides),
        endpoint: (ref: string) => {
          if (typeof ref !== "string") throw new TrayError("InvalidEndpoint", { ref });
          return endpointOf(doc, slotElement("slides", ref));
        },
        projectChanges(diff) {
          if (!isDiff(diff)) return [];
          return [...diff.changedInputs, ...diff.recomputedDependents];
        },
        async dependencies() { return []; },
        async readScalar(element, at) {
          const slotKey = slotKeyOf(element);
          const { state } = await slides.read(at === undefined ? {} : { at });
          const slot = state.slots.find(item => item.slotKey === slotKey);
          return slot?.value ?? { kind: "blank" };
        },
        writeEdits(element, value, sourceDoc, sourceRev) {
          return [{ op: "bind", slot: { slotKey: slotKeyOf(element), sourceDoc, sourceRev, value } }];
        },
      };
    },
  };
}
