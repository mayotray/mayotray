import { readFileSync } from "node:fs";

export function loadMarkdownWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/markdown.wasm", import.meta.url));
}
