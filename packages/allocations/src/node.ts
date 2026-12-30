import { readFileSync } from "node:fs";

export function loadAllocationsWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/allocations.wasm", import.meta.url));
}
