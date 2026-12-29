import { createPdf } from "@mayotray/pdf";

export const report = {
  kind: "layout", header: "Quarterly review", footer: "Internal",
  blocks: [
    { kind: "text", text: "H1 receipts (€)", font: "Helvetica-Bold", align: "center", size: 18 },
    { kind: "rule" },
    { kind: "table", headers: ["Quarter", "Receipts"], rows: [["Q1", "42"], ["Q2", "57"]], right: [1] },
    { kind: "bars", labels: ["Q1", "Q2"], values: [42, 57] },
    { kind: "pageBreak" },
    { kind: "callout", text: "Résumé\nQ2 exceeded Q1." },
    { kind: "rect", width: 80, height: 24 },
  ],
};

export async function publish(source) {
  const pdf = createPdf({ wasm: new Uint8Array(source) });
  const inspection = pdf.inspect(report);
  const { pages, bytes } = pdf.render(report);
  if (pages !== 2 || inspection.pages !== pages || inspection.bytes !== bytes.length) throw new Error("Page or size mismatch");
  const output = new Uint8Array(32 + bytes.length);
  output.set(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
  output.set(bytes, 32);
  return output;
}
