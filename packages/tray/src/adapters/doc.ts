import { resolveBuild, type Tx } from "@mayotray/host";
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

function slotOf(state: Snapshot, slotKey: string) {
  let binding: SlotBinding | undefined;
  for (const node of state.doc_nodes) {
    for (const block of node.blocks) {
      for (const row of block.rows) {
        for (const part of row) {
          if (part.kind !== "slot" || part.slot.slotKey !== slotKey) continue;
          if (binding && binding.expected !== part.slot.expected) throw new TrayError("InvalidEndpoint", { slotKey });
          binding = part.slot;
        }
      }
    }
  }
  if (!binding) throw new TrayError("InvalidEndpoint", { slotKey });
  const slot = state.doc_slots.find(item => item.slotKey === slotKey);
  const hints: TargetHints = { expected: binding.expected };
  if (binding.format !== undefined) hints.format = binding.format;
  if (slot) hints.sourceDoc = slot.sourceDoc;
  return { slot, hints };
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
          if (!isDiff(diff) || diff.changedInputs.some(({ element }) => element.named.key.startsWith("block/"))) {
            return undefined;
          }
          return [...diff.changedInputs, ...diff.recomputedDependents];
        },
        async dependencies() { return []; },
        async targetHints(element, at?: Tx) {
          const { state } = await document.read(at === undefined ? {} : { at });
          return slotOf(state, slotKeyOf(element)).hints;
        },
        async readScalar(element, at) {
          const { state } = await document.read(at === undefined ? {} : { at });
          return slotOf(state, slotKeyOf(element)).slot?.value ?? { kind: "blank" };
        },
        writeEdits(element, value, sourceDoc, sourceRev) {
          return [{ op: "bind", slot: { slotKey: slotKeyOf(element), sourceDoc, sourceRev, value } }];
        },
      };
    },
  };
}
