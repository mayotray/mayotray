import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { createDoc, createDurableDoc } from "@mayotray/doc";
import type { Part, Scalar, SlotBinding, Snapshot } from "@mayotray/doc";
import { loadDocWasm } from "@mayotray/doc/node";
import { MemoryStorage, runFindingsConformance } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { expect, it } from "vitest";

const issuer = "mayotray.doc";
const wasm = loadDocWasm();
const doc = createDoc({ wasm });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const empty = doc.init({ ctx }).state;
const slotKey = "revenue";
const sourceRev = { tx: "1", digest: "a".repeat(64), engine: "mayotray.sheet/1" };
const required: SlotBinding = { slotKey, expected: "text" };
const fallback: SlotBinding = { ...required, fallback: { kind: "text", value: "Pending" } };
const amount: SlotBinding = { slotKey, expected: "currency_minor", format: "USD" };
const slot = (value: Scalar) => ({ slotKey, sourceDoc: "model", sourceRev, value });
const part = (binding: SlotBinding): Part => ({ kind: "slot", slot: binding });

function document(bindings: SlotBinding[], value?: Scalar): Snapshot {
  return {
    ...empty,
    doc_root: { kind: "document", title: "Memo", theme: [] },
    doc_nodes: [{
      kind: "section", id: "body", title: "Body",
      blocks: [{ kind: "paragraph", id: "p", rows: [bindings.map(part)] }],
    }],
    doc_slots: value ? [slot(value)] : [],
  };
}

it("checks every occurrence against its own expectation without hiding errors behind fallback", () => {
  for (const value of [undefined, { kind: "blank" }] as const) {
    const state = document([fallback, required, fallback], value);
    const { findings, coverage } = doc.findings({ state });
    expect(coverage).toEqual({ kind: "complete" });
    expect(findings.map(item => item.code)).toEqual(["FallbackUsed", "UnboundSlot", "FallbackUsed"]);
    expect(new Set(findings.map(item => item.causeKey)).size).toBe(3);
    expect(findings.map(item => item.subject)).toEqual(["0", "1", "2"].map(column => ({
      resource: { namespace: issuer, segments: ["nodes", "body", "blocks", "p", "rows", "0", column] },
    })));
    expect(() => doc.renderResolvedAst({ state })).toThrow("UnboundSlot");
  }
  const mixed = document([required, amount, required], { kind: "text", value: "12" });
  expect(doc.findings({ state: mixed }).findings).toMatchObject([{ code: "TypeMismatch", severity: "error" }]);
  const blocked = document([fallback, amount], { kind: "errorCode", value: "#DIV/0!" });
  expect(doc.findings({ state: blocked }).findings).toMatchObject([
    { code: "ErrorValue", detail: "#DIV/0!", severity: "error" },
    { code: "ErrorValue", detail: "#DIV/0!", severity: "error" },
  ]);
  expect(() => doc.renderResolvedAst({ state: blocked })).toThrow("ErrorValueBlocked");
});

it("uses the renderer's value, format and fallback validation on drafts", () => {
  const date: SlotBinding = { slotKey, expected: "date" };
  const asset: SlotBinding = { slotKey, expected: "asset_uri" };
  const cases: [SlotBinding, Scalar, string][] = [
    [date, { kind: "text", value: "2025-02-29" }, "TypeMismatch"],
    [asset, { kind: "text", value: "asset:bad path" }, "TypeMismatch"],
    [amount, { kind: "i64Decimal", value: "9223372036854775808" }, "InvalidFormat"],
    [amount, { kind: "i64Decimal", value: "01" }, "InvalidFormat"],
    [{ ...amount, format: "usd" }, { kind: "i64Decimal", value: "100" }, "InvalidFormat"],
    [{ ...date, fallback: { kind: "text", value: "not a date" } }, { kind: "text", value: "2024-02-29" }, "TypeMismatch"],
    [required, { kind: "text", value: " undefined " }, "TypeMismatch"],
    [fallback, { kind: "text", value: " #REF! " }, "ErrorValue"],
  ];
  for (const [binding, value, code] of cases) {
    const state = document([binding], value);
    expect(doc.findings({ state }).findings).toMatchObject([{ severity: "error", code }]);
    expect(() => doc.renderResolvedAst({ state })).toThrow();
  }
  const zero = document([amount], { kind: "i64Decimal", value: "0" });
  expect(doc.findings({ state: zero }).findings).toEqual([]);
  expect(doc.renderMarkdown({ state: zero })).toContain("USD 0.00");
});

it("conforms against the real guest and points at an actual Link slot", () => {
  const link = createLink(loadLinkWasm());
  const report = runFindingsConformance({
    issuer, wasm, sdk: doc.findings,
    positive: document([required]), negative: document([required], { kind: "text", value: "ok" }),
  });
  expect(report.findings).toMatchObject([{ code: "UnboundSlot", issuer }]);
  const affected = report.findings[0]!.affectedSelectors![0]!;
  expect(link.selectorOverlaps({ named: { namespace: issuer, key: "slot/revenue" } }, affected)).toBe(true);
  expect(() => doc.findings({ state: empty, tx: "9" } as never)).toThrow("InvalidRequest");
});

it("matches absent and blank fallback provenance at retained revisions", async () => {
  const durable = createDurableDoc({
    wasm, store: { actor: "editor", doc: "memo", storage: new MemoryStorage(), brain: createBrain({ wasm: loadBrainWasm() }),
      authorize: () => true, sampleContext: () => ctx },
  });
  await durable.create({ requestId: "create" });
  const template = document([fallback, fallback]);
  await durable.apply({
    baseTx: "0", requestId: "draft", edits: [{ op: "setTemplate", root: template.doc_root, nodes: template.doc_nodes }],
  });
  await durable.apply({ baseTx: "1", requestId: "blank", edits: [{ op: "bind", slot: slot({ kind: "blank" }) }] });
  const filled = { ...slot({ kind: "text", value: "ready" }), sourceRev: { ...sourceRev, tx: "2" } };
  await durable.apply({ baseTx: "2", requestId: "fill", edits: [{ op: "bind", slot: filled }] });
  for (const at of ["1", "2"]) {
    const ast = await durable.renderResolvedAst({ at });
    expect(ast.nodes[0]!.blocks[0]!.rows[0]!.map(p => p.provenance?.fallback)).toEqual([true, true]);
    const report = await durable.findings({ at });
    expect(report.findings.map(item => [item.code, item.severity])).toEqual([
      ["FallbackUsed", "notice"], ["FallbackUsed", "notice"],
    ]);
    const { state } = await durable.snapshot({ at });
    expect(report).toEqual(doc.findings({ state }));
  }
  expect(await durable.findings()).toEqual({ version: 1, coverage: { kind: "complete" }, findings: [] });
});

it("does not report complete coverage after the finding or resolution limit", () => {
  const state = document([fallback]);
  const rows = Array.from({ length: 17 }, () => Array.from({ length: 64 }, () => part(fallback)));
  state.doc_nodes = [{ ...state.doc_nodes[0]!, blocks: [{ kind: "table", id: "t", rows }] }];
  const report = doc.findings({ state });
  expect(report.coverage).toEqual({ kind: "truncated", reason: "FindingCount", bound: 1024 });
  expect(report.findings).toHaveLength(1024);
  state.doc_slots = [slot({ kind: "text", value: "x".repeat(4096) })];
  expect(doc.findings({ state })).toEqual({
    version: 1, coverage: { kind: "incomplete", reason: "ResolutionLimit" }, findings: [],
  });
  expect(() => doc.renderResolvedAst({ state })).toThrow("LimitExceeded");
});
