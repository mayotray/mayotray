import { readFileSync } from "node:fs";

export function loadQueueWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/queue.wasm", import.meta.url));
}
