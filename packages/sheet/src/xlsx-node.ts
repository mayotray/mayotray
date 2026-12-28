import { readFileSync } from "node:fs";

export function loadXlsxWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/sheet_xlsx.wasm", import.meta.url));
}
