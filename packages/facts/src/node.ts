import { readFileSync } from "node:fs";

export function loadFactsWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/facts.wasm", import.meta.url));
}
