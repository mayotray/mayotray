import { EngineError, loadEngine, type EngineReply } from "@mayotray/host";
import { expect, it, vi } from "vitest";
import { createPdf, PdfError, type Document } from "../src/index.js";

vi.mock("@mayotray/host", { spy: true });

const document: Document = { kind: "layout", blocks: [{ kind: "text", text: "Test" }] };
const content = "%PDF-1.4\n\xff\n%%EOF\n";
const summary = { pages: 1, bytes: content.length };
const result = { ...summary, pdfBase64: btoa(content) };

function fixture(reply: EngineReply, capabilities = ["inspect", "render"]) {
  const run = vi.fn(() => reply);
  vi.mocked(loadEngine).mockReturnValue({
    info: { abi: 1, kit: "mayotray.pdf", schema: 1, capabilities, hooks: [] }, run,
  });
  return { pdf: createPdf({ wasm: new Uint8Array() }), run };
}

it("keeps the document nested in ABI v1 and decodes independent binary buffers", () => {
  const { pdf, run } = fixture({ v: 1, ok: true, value: result });
  const first = pdf.render(document);
  expect(run).toHaveBeenCalledWith({ v: 1, op: "render", document });
  expect(first).toEqual({ pages: 1, bytes: Uint8Array.from(content, c => c.charCodeAt(0)) });
  first.bytes.fill(0);
  expect(pdf.render(document).bytes[0]).toBe(0x25);
  const inspector = fixture({ v: 1, ok: true, value: summary });
  expect(inspector.pdf.inspect(document)).toEqual(summary);
  expect(inspector.run).toHaveBeenCalledWith({ v: 1, op: "inspect", document });
});

it("rejects missing capabilities, unexpected keys, invalid sizes and malformed bytes", () => {
  expect(() => fixture({ v: 1, ok: true, value: summary }, ["inspect"])).toThrow(EngineError);
  for (const value of [null, result, { ...summary, bytes: 0 }, { ...summary, pages: 0 }, { ...summary, pages: 257 }]) {
    const { pdf } = fixture({ v: 1, ok: true, value });
    expect(() => pdf.inspect(document)).toThrow(EngineError);
  }
  for (const value of [
    summary, { ...result, extra: true }, { ...result, bytes: result.bytes - 1 },
    { ...result, pdfBase64: "!".repeat(result.pdfBase64.length) }, { ...result, pdfBase64: btoa("a".repeat(content.length)) },
  ]) {
    const { pdf } = fixture({ v: 1, ok: true, value });
    expect(() => pdf.render(document)).toThrow(EngineError);
  }
});

it("keeps error details and causes in the same argument positions as HostError", () => {
  const cause = new TypeError("bad");
  const error = new PdfError("InvalidRequest", { reason: "test" }, { cause });
  expect(error).toMatchObject({ name: "PdfError", code: "InvalidRequest", details: { reason: "test" }, cause });
  expect(new PdfError("Unsupported").details).toEqual({});
  const { pdf } = fixture({ v: 1, ok: true, value: summary });
  const huge = { ...document, fonts: Array(9).fill({ name: "A", bytes: "" }) };
  expect(() => pdf.inspect(huge)).toThrow(expect.objectContaining({
    code: "LimitExceeded", details: { reason: "fonts", observed: 9, limit: 8 },
  }));
});

it("distinguishes declared domain refusals from malformed engine replies", () => {
  for (const code of ["InvalidRequest", "InvalidSnapshot", "Unsupported", "LimitExceeded", "UnsupportedVersion"]) {
    const { pdf } = fixture({ v: 1, ok: false, code, details: {} });
    expect(() => pdf.render(document)).toThrow(PdfError);
    expect(() => pdf.inspect(document)).toThrow(expect.objectContaining({ code, details: {} }));
  }
  for (const [code, details] of [["Other", {}], ["InvalidRequest", { extra: true }]] as const) {
    const { pdf } = fixture({ v: 1, ok: false, code, details });
    expect(() => pdf.inspect(document)).toThrow(EngineError);
  }
});
