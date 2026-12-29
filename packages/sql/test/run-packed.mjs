import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sqlWasmUrl } from "@mayotray/sql";
import { loadSqlWasm } from "@mayotray/sql/node";
import { replay } from "./replay.ts";

assert.equal(sqlWasmUrl.href, import.meta.resolve("@mayotray/sql/wasm/mayotray_sql.wasm"));
assert.deepEqual(loadSqlWasm(), readFileSync(sqlWasmUrl));
const wasm = new WebAssembly.Module(loadSqlWasm());
assert.deepEqual(WebAssembly.Module.imports(wasm), []);
assert.equal(WebAssembly.Module.exports(wasm).length, 6);
assert.deepEqual(Object.fromEntries(WebAssembly.Module.exports(wasm).map(({ name, kind }) => [name, kind])), {
  __blood_last_trap_ptr: "function", __wasm_call_ctors: "function", blood_alloc: "function",
  blood_free: "function", mayotray_run: "function", memory: "memory",
});
const brain = new WebAssembly.Module(readFileSync("brain.wasm"));
process.stdout.write(await replay(wasm, brain));
