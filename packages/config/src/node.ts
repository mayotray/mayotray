import { readFileSync } from "node:fs";

export function loadConfigWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/mayotray_config.wasm", import.meta.url));
}
