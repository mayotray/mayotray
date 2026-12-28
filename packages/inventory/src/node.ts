import { readFileSync } from "node:fs";

export function loadInventoryWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/inventory.wasm", import.meta.url));
}
