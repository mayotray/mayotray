import { readFileSync } from "node:fs";

export function loadCommitmentsWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/commitments.wasm", import.meta.url));
}
