import { readFileSync } from "node:fs";

export function loadLinkWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/link.wasm", import.meta.url));
}
