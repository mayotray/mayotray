import { readFileSync } from "node:fs";

export function loadCalendarWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/calendar.wasm", import.meta.url));
}
