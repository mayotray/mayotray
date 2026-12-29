import { readFileSync } from "node:fs";

export function loadVideoWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/video.wasm", import.meta.url));
}
