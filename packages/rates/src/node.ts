import { readFileSync } from "node:fs";

export function loadRatesWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/rates.wasm", import.meta.url));
}
