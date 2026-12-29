import { writeFileSync } from "node:fs";
import { createPdf, pdfWasmUrl, type Document } from "@mayotray/pdf";
import { digest, requireInput, wasm, type Options, type Report, type Row } from "./contract.js";
import { kindOf } from "./registry.js";

const sources = ["doc", "ledger", "slides", "sheet"];
export function isPdfDocument(data: Row) {
  return data.kind === "layout" || typeof data.kind === "string" && sources.includes(data.kind);
}

export function pdf(data: Row, args: Options): Report {
  requireInput(args.verb === "inspect" || args.verb === "render", "PDF supports inspect and render only");
  requireInput(!args.partial && args.time === undefined, "Unexpected PDF options");
  const kind = kindOf(data);
  requireInput((kind && sources.includes(kind) || isPdfDocument(data)) &&
    (args.kind === undefined || args.kind === "pdf" || args.kind === kind), "Expected a PDF document or supported snapshot");
  const document = (kind ? { kind, snapshot: data } : data) as Document;
  const client = createPdf({ wasm: wasm(pdfWasmUrl) });
  const summary = `pdf · ${args.verb}`;
  if (args.verb === "inspect") return { summary, digest: digest(data), counts: client.inspect(document) };
  const { pages, bytes } = client.render(document);
  writeFileSync(args.out!, bytes, { flag: "wx", mode: 0o600 });
  return { summary, digest: digest(data), counts: { pages, bytes: bytes.length } };
}
