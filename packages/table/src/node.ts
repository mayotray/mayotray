import { readFileSync } from "node:fs";

export function loadTableWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/table.wasm", import.meta.url));
}
