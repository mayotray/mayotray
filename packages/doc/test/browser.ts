import { createDoc, createDurableDoc } from "@mayotray/doc";
import type { DocClient, WasmSource } from "@mayotray/doc";
import { createDocxCodec } from "@mayotray/doc/docx";
import { canonical, createWasmBrainPort, MemoryStorage } from "@mayotray/host";

export function report(doc: DocClient) {
  const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
  return doc.apply({
    ...doc.init({ ctx }), baseTx: "0", ctx,
    edits: [{
      op: "setTemplate",
      root: { kind: "document", title: "Close & review", theme: [
        { key: "docx.list.steps", value: "decimal" },
        { key: "docx.run.revenue.0.1", value: "bold italic" },
      ] },
      nodes: [{ kind: "section", id: "summary", title: "Actuals", blocks: [
        { kind: "paragraph", id: "revenue", rows: [[{ kind: "literal", text: "Revenue: " },
          { kind: "slot", slot: { slotKey: "net", expected: "currency_minor", format: "USD" } }]] },
        { kind: "bullets", id: "steps", rows: [
          [{ kind: "literal", text: "Verify the ledger" }], [{ kind: "literal", text: "Publish résumé" }],
        ] },
      ] }],
    }, {
      op: "bind", slot: {
        slotKey: "net", sourceDoc: "ledger", sourceRev: { tx: "8", engine: "mayotray.ledger/1", digest: "a".repeat(64) },
        value: { kind: "i64Decimal", value: "9007199254740993" },
      },
    }],
  }).state;
}

export function publish(wasm: WasmSource, codecWasm: WasmSource) {
  const doc = createDoc({ wasm });
  const codec = createDocxCodec({ wasm: codecWasm });
  const state = report(doc);
  const { bytes, losses } = codec.export(state);
  const imported = codec.import(bytes);
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || losses.length || imported.losses.length ||
      canonical(imported.snapshot) !== canonical(state) ||
      !doc.renderMarkdown({ state: imported.snapshot }).includes("USD 90071992547409.93")) {
    throw new Error("DOCX did not preserve the native report and linked amount");
  }
  return bytes;
}

export async function render(wasm: BufferSource, brainBytes: BufferSource) {
  const doc = createDurableDoc({
    wasm,
    store: {
      doc: "browser",
      actor: "browser-fixture",
      brain: createWasmBrainPort(new WebAssembly.Module(brainBytes)),
      storage: new MemoryStorage(),
      authorize: () => true,
      sampleContext: () => ({ clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" }),
    },
  });
  await doc.create({ requestId: "create" });
  await doc.apply({
    requestId: "browser-publish",
    baseTx: "0",
    edits: [{ op: "setTemplate", root: { kind: "deck", title: "Browser deck" }, nodes: [] }],
  });
  return doc.renderMarkdown({ at: "1" });
}
