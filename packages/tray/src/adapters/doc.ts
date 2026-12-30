import { resolveBuild } from "@mayotray/host";
import type { MutationDiff, SlotBinding, Snapshot } from "@mayotray/doc";
import { createDurableDoc } from "@mayotray/doc";
import { TrayError } from "../error.js";
import { endpointOf, slotElement, slotKeyOf } from "../endpoints.js";
import { asDurable } from "../host.js";
import type { AdapterStore, EngineAdapter, OpenedEngine, WasmSource } from "../types.js";
import type { TargetHints } from "../values.js";

function isDiff(value: unknown): value is MutationDiff {
  return value !== null && typeof value === "object" && "changedInputs" in value && "recomputedDependents" in value;
}

function bindingsOf(state: Snapshot): Map<string, SlotBinding> {
  const found = new Map<string, SlotBinding>();
  for (const node of state.doc_nodes) {
    for (const block of node.blocks) {
      for (const row of block.rows) {
        for (const part of row) {
          if (part.kind === "slot") found.set(part.slot.slotKey, part.slot);
        }
      }
    }
  }
  return found;
}

function hintsOf(binding: SlotBinding | undefined): TargetHints {
  if (!binding) return {};
  return binding.format === undefined
    ? { expected: binding.expected }
    : { expected: binding.expected, format: binding.format };
}

export function createDocAdapter(wasm: WasmSource): EngineAdapter {
  const compiled = resolveBuild(wasm);
  return {
    kind: "doc",
    open(doc, store: AdapterStore): OpenedEngine {
      const document = createDurableDoc({
        wasm: compiled,
        store: {
          doc, storage: store.storage, actor: store.actor, brain: store.brain,
          authorize: store.authorize, sampleContext: store.sampleContext,
          requireBuild: store.requireBuild, build: store.build,
        },
      });
      return {
        kind: "doc",
        doc,
        host: asDurable(document),
        endpoint: (ref: string) => {
          if (typeof ref !== "string") throw new TrayError("InvalidEndpoint", { ref });
          return endpointOf(doc, slotElement("doc", ref));
        },
        projectChanges(diff) {
          if (!isDiff(diff)) return [];
          return [...diff.changedInputs, ...diff.recomputedDependents];
        },
        async dependencies() { return []; },
        async targetHints(element) {
          const { state } = await document.read();
          return hintsOf(bindingsOf(state).get(slotKeyOf(element)));
        },
        async readScalar(element, at) {
          const slotKey = slotKeyOf(element);
          const { state } = await document.read(at === undefined ? {} : { at });
          const slot = state.doc_slots.find(item => item.slotKey === slotKey);
          return slot?.value ?? { kind: "blank" };
        },
        writeEdits(element, value, sourceDoc, sourceRev) {
          return [{ op: "bind", slot: { slotKey: slotKeyOf(element), sourceDoc, sourceRev, value } }];
        },
      };
    },
  };
}
