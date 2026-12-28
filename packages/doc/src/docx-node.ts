import { readFileSync } from "node:fs";

export function loadDocxWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/mayotray_doc_docx.wasm", import.meta.url));
}
