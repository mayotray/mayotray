import { readFileSync } from "node:fs";

export function loadTodosWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/todos.wasm", import.meta.url));
}
