import { readFileSync } from "node:fs";

export function loadPdfWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/mayotray_pdf.wasm", import.meta.url));
}
