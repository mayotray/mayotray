import { readFileSync } from "node:fs";

export function loadDocWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/mayotray_doc.wasm", import.meta.url));
}
