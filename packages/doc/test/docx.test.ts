import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createDoc } from "@mayotray/doc";
import type { Snapshot } from "@mayotray/doc";
import { createDocxCodec, DocxError, docxWasmUrl } from "@mayotray/doc/docx";
import { loadDocxWasm } from "@mayotray/doc/docx/node";
import { loadDocWasm } from "@mayotray/doc/node";
import { EngineError } from "@mayotray/host";
import { expect, it } from "vitest";
import { report } from "./browser.js";
import { wordFile } from "./word-fixture.js";

const wasm = new WebAssembly.Module(loadDocxWasm());
const codec = createDocxCodec({ wasm });
const doc = createDoc({ wasm: loadDocWasm() });
const state = report(doc);

it("loads only the DOCX ABI and preserves native slots, revisions, formatting and exact ZIP bytes", () => {
  assert(docxWasmUrl);
  expect(docxWasmUrl.href).toBe(import.meta.resolve("@mayotray/doc/wasm/mayotray_doc_docx.wasm"));
  expect(loadDocxWasm()).toEqual(readFileSync(docxWasmUrl));
  expect(WebAssembly.Module.imports(wasm)).toEqual([]);
  expect(codec.info()).toEqual({ abi: 1, kit: "mayotray.doc.docx", schema: 1, capabilities: ["export", "import"], hooks: [] });
  expect(() => createDocxCodec({ wasm: loadDocWasm() })).toThrow(EngineError);
  expect(() => createDoc({ wasm })).toThrow(EngineError);
  const { bytes, losses } = codec.export(state);
  expect(losses).toEqual([]);
  expect([...bytes.slice(0, 4)]).toEqual([80, 75, 3, 4]);
  expect(Buffer.from(bytes).includes("word/mayotray.json")).toBe(true);
  const padded = new Uint8Array(bytes.length + 8);
  padded.set(bytes, 3);
  const imported = codec.import(padded.subarray(3, 3 + bytes.length));
  expect(imported).toEqual({ snapshot: state, losses: [] });
  expect(codec.import(bytes.buffer)).toEqual(imported);
  expect(createDocxCodec({ wasm: loadDocxWasm() }).export(imported.snapshot, { partial: false })).toEqual({ bytes, losses });
  expect(doc.renderMarkdown({ state: imported.snapshot })).toContain("USD 90071992547409.93");
});

it("reads foreign Word content and requires opt-in for comments and stale native metadata", () => {
  const clean = codec.import(wordFile());
  expect(clean.losses).toEqual([]);
  expect(clean.snapshot.doc_root.title).toBe("Review");
  expect(clean.snapshot.doc_nodes[0]?.title).toBe("Decision");
  const comments = wordFile({ comments: true });
  const stale = wordFile({ snapshot: state });
  for (const options of [undefined, {}, { partial: false }]) {
    expect(() => codec.import(comments, options)).toThrow(new DocxError("Unsupported"));
    expect(() => codec.import(stale, options)).toThrow(new DocxError("Unsupported"));
  }
  const partial = codec.import(comments, { partial: true });
  expect(partial.losses).toContainEqual({ code: expect.any(String), location: expect.any(String), detail: expect.any(String) });
  expect(doc.renderMarkdown({ state: partial.snapshot })).toContain("Edited in Word");
  const edited = codec.import(stale, { partial: true });
  expect(edited.losses).toContainEqual({ code: "StaleSnapshot", location: "word/mayotray.json", detail: expect.any(String) });
  expect(edited.snapshot).toEqual(clean.snapshot);
});

it("reports asset references rather than fetching them or silently dropping their meaning", () => {
  const asset: Snapshot = { ...state, doc_root: { ...state.doc_root, theme: [] }, doc_slots: [], doc_nodes: [{
    id: "cover", kind: "section", title: "Brand", blocks: [
      { id: "logo", kind: "asset_ref", rows: [[{ kind: "literal", text: "brand:logo_v1" }]] },
    ],
  }] };
  for (const options of [undefined, {}, { partial: false }]) {
    expect(() => codec.export(asset, options)).toThrow(new DocxError("Unsupported"));
  }
  const result = codec.export(asset, { partial: true });
  expect(result.losses).toContainEqual({ code: expect.any(String), location: expect.any(String), detail: expect.any(String) });
  expect(codec.export(asset, { partial: true })).toEqual(result);
  expect(Buffer.from(result.bytes).includes("word/mayotray.json")).toBe(true);
});

it("blocks tagged source errors even with partial mode and preserves the native refusal location", () => {
  const bad: Snapshot = { ...state, doc_slots: state.doc_slots.map(slot => ({
    ...slot, value: { kind: "errorCode", value: "#DIV/0!" },
  })) };
  const unused: Snapshot = { ...state, doc_slots: [...state.doc_slots, ...bad.doc_slots.map(slot => ({ ...slot, slotKey: "unused" }))] };
  for (const partial of [false, true]) {
    expect(() => codec.export(bad, { partial })).toThrow(expect.objectContaining({
      name: "DocxError", code: "ErrorValueBlocked",
      details: { errorCode: "#DIV/0!", location: { nodeId: "summary", blockId: "revenue", slotKey: "net" } },
    }));
    expect(() => codec.export(unused, { partial })).toThrow(new DocxError("ErrorValueBlocked", {
      errorCode: "#DIV/0!", location: { nodeId: "", blockId: "", slotKey: "unused" },
    }));
  }
});

it("rejects malformed options, oversized bytes and truncated archives in either mode", () => {
  for (const options of [null, [], { partial: "true" }, { partial: true, extra: 1 }, { get partial() { return true; } }]) {
    expect(() => codec.export(state, options as never)).toThrow(new DocxError("InvalidRequest"));
    expect(() => codec.import(new Uint8Array(), options as never)).toThrow(new DocxError("InvalidRequest"));
  }
  for (const partial of [false, true]) {
    expect(() => codec.import(Uint8Array.of(80, 75, 3, 4), { partial })).toThrow(new DocxError("InvalidZip"));
    expect(() => codec.import(new Uint8Array(6 * 1024 * 1024), { partial })).toThrow(new DocxError("LimitExceeded"));
  }
});
