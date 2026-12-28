import { readFileSync } from "node:fs";

export function loadPolicyWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/mayotray_policy.wasm", import.meta.url));
}
