import { readFileSync } from "node:fs";
import { createSql } from "./sql.js";
import type { SqlClient } from "./sql.js";

export function loadSqlWasm(): Uint8Array<ArrayBuffer> {
  return readFileSync(new URL("./wasm/mayotray_sql.wasm", import.meta.url));
}

export function loadSql(): SqlClient {
  return createSql({ wasm: loadSqlWasm() });
}
