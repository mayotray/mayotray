import { readFileSync } from "node:fs";

export function loadBrainWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/mayotray_brain.wasm", import.meta.url));
}
