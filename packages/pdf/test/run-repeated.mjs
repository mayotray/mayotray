import { createHash } from "node:crypto";
import { createPdf } from "@mayotray/pdf";
import { loadPdfWasm } from "@mayotray/pdf/node";
import { mappedFont } from "./font.mjs";

const pdf = createPdf({ wasm: loadPdfWasm() });
const document = {
  kind: "layout", font: "Mapped", fonts: [{ name: "Mapped", bytes: mappedFont() }],
  blocks: [{ kind: "text", text: "Repeated 東京" }],
};
const results = new Set();
for (let i = 0; i < 64; i++) {
  const inspection = pdf.inspect(document);
  const { pages, bytes } = pdf.render(document);
  results.add(JSON.stringify({ inspection, pages, sha256: createHash("sha256").update(bytes).digest("hex") }));
}
process.stdout.write(`[${[...results]}]`);
