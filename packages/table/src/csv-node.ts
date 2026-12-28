import { readFileSync } from "node:fs";

export function loadTableCsvWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/csv.wasm", import.meta.url));
}
