import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createDoc, DocError, docWasmUrl } from "@mayotray/doc";
import type { Edit, Part, Scalar, Snapshot, WasmSource } from "@mayotray/doc";
import { loadDocWasm } from "@mayotray/doc/node";
import { EngineError } from "@mayotray/host";
import { expect, it } from "vitest";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const wasm = new WebAssembly.Module(loadDocWasm());
const doc = createDoc({ wasm });
const empty = doc.init({ ctx }).state;
const ref: Part = { kind: "slot", slot: { slotKey: "net", expected: "currency_minor", format: "USD" } };
const template = (part: Part = ref, color = "navy"): Edit => ({
  op: "setTemplate", root: { kind: "document", title: "Close", theme: [{ key: "accent", value: color }] },
  nodes: [
    { kind: "section", title: "Actuals", id: "summary", blocks: [
      { kind: "paragraph", id: "revenue", rows: [[{ kind: "literal", text: "Revenue: " }, part]] },
      { kind: "paragraph", id: "color", rows: [[{ kind: "token", token: "accent" }]] },
    ] },
  ],
});
const sourceRev = { tx: "1", engine: "mayotray.ledger/1", digest: "a".repeat(64) };
const bind = (value: Scalar, rev = sourceRev): Edit =>
  ({ op: "bind", slot: { slotKey: "net", sourceDoc: "ledger", sourceRev: rev, value } });
const apply = (state: Snapshot, ...edits: Edit[]) => doc.apply({ state, ctx, baseTx: state.tx, edits });
const exactAmount = bind({ kind: "i64Decimal", value: "-9223372036854775808" });

it("runs the installed release asset as bytes or module with precisely the six expected exports", async () => {
  assert(docWasmUrl);
  expect(docWasmUrl.href).toBe(import.meta.resolve("@mayotray/doc/wasm/mayotray_doc.wasm"));
  expect(loadDocWasm()).toEqual(readFileSync(docWasmUrl));
  expect(WebAssembly.Module.imports(wasm)).toEqual([]);
  expect(WebAssembly.Module.exports(wasm).map(item => item.name).sort()).toEqual([
    "__blood_last_trap_ptr", "__wasm_call_ctors", "blood_alloc", "blood_free", "mayotray_run", "memory",
  ]);
  const browserBytes = await new Response(loadDocWasm()).arrayBuffer();
  expect(createDoc({ wasm: browserBytes }).info()).toEqual({
    abi: 1, kit: "mayotray.doc", schema: 1, hooks: [],
    capabilities: ["apply", "diffRevisions", "fork", "init", "renderMarkdown", "renderResolvedAst", "transition", "validate"],
  });
  expect(() => createDoc({ wasm: Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0) satisfies WasmSource })).toThrow(EngineError);
  expect(() => doc.renderMarkdown({ state: empty, op: "info" } as never)).toThrow(DocError);
});

it("authors a typed memo and renders exact i64 currency, themed parts, and revision provenance", () => {
  const { state, diff } = apply(empty, template(), exactAmount);
  expect(doc.validate({ state })).toEqual({ tx: "1" });
  expect(doc.renderMarkdown({ state })).toBe("# Close\n\n## Actuals\n\nRevenue: USD -92233720368547758.08\n\nnavy\n");
  const ast = doc.renderResolvedAst({ state });
  expect(ast.nodes[0]?.blocks[0]?.rows[0]?.[1]).toEqual({
    text: "USD -92233720368547758.08", provenance: { slotKey: "net", sourceDoc: "ledger", sourceRev, fallback: false },
  });
  expect(ast.nodes[0]?.blocks[1]?.rows[0]?.[0]).toEqual({ text: "navy", token: "accent" });
  expect(doc.diffRevisions({ before: empty, after: state })).toEqual(diff);
  const themed = apply(state, template(ref, "teal"));
  expect(themed.diff).toMatchObject({ sections: ["summary"], slides: [], blocks: ["color"],
    changedInputs: [{ element: { named: { namespace: "mayotray.doc", key: "theme/accent" } } }],
  });
  expect(themed.state.doc_slots).toEqual(state.doc_slots);
});

it("distinguishes missing, blank, error and mismatched Link scalars without coercion", () => {
  const location = { blockId: "revenue", nodeId: "summary", slotKey: "net" };
  expect(() => apply(empty, template())).toThrow(expect.objectContaining({ code: "UnboundSlot", details: { location } }));
  const withFallback = template({ kind: "slot", slot: {
    slotKey: "net", expected: "currency_minor", format: "USD", fallback: { kind: "i64Decimal", value: "0" },
  } });
  const { state: fallback } = apply(empty, withFallback);
  const resolved = (state: Snapshot) => doc.renderResolvedAst({ state }).nodes[0]?.blocks[0]?.rows[0]?.[1];
  expect(resolved(fallback)).toEqual({ text: "USD 0.00", provenance: {
    slotKey: "net", sourceDoc: null, sourceRev: null, fallback: true,
  } });
  const { state: blank } = apply(fallback, bind({ kind: "blank" }));
  expect(resolved(blank)?.provenance).toEqual({ slotKey: "net", sourceDoc: "ledger", sourceRev, fallback: true });
  expect(() => apply(fallback, bind({ kind: "errorCode", value: "#DIV/0!" }))).toThrow(expect.objectContaining({
    code: "ErrorValueBlocked", details: { errorCode: "#DIV/0!", location },
  }));
  for (const value of [
    { kind: "bool", value: false }, { kind: "floatBits", value: "8000000000000000" }, { kind: "text", value: "0" },
  ] satisfies Scalar[]) {
    expect(() => apply(fallback, bind(value))).toThrow(expect.objectContaining({ code: "TypeMismatch", details: { location } }));
  }
  expect(() => apply(fallback, bind({ kind: "i64Decimal", value: "-0" }))).toThrow("InvalidRequest");
  expect(() => apply(blank, exactAmount)).toThrow(expect.objectContaining({ code: "StaleRevision", details: { slotKey: "net" } }));
  expect(apply(blank, { op: "unbind", slotKey: "net" }).state.doc_slots).toEqual([]);
});

it("validates u64 transaction strings and compares retained states in either direction", () => {
  const before = { ...empty, tx: "9007199254740992" };
  const { state, diff } = apply(before, template(), exactAmount);
  expect(state.tx).toBe("9007199254740993");
  expect(doc.diffRevisions({ before, after: state })).toEqual(diff);
  expect(doc.diffRevisions({ before: state, after: before })).toMatchObject({
    baseTx: state.tx, tx: before.tx, sections: diff.sections, blocks: diff.blocks,
  });
  expect(doc.fork({ state }).state).toEqual({ ...state, tx: "0" });
  const result = doc.transition({ state, ctx, baseTx: state.tx, target: before });
  expect(result.state).toEqual({ ...before, tx: "9007199254740994" });
  expect(() => doc.apply({ state, ctx, baseTx: "0", edits: [template()] })).toThrow(expect.objectContaining({
    code: "Conflict", details: { headTx: state.tx },
  }));
});
