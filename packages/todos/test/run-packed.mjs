import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { todosWasmUrl } from "@mayotray/todos";
import { loadTodosWasm } from "@mayotray/todos/node";
import { publish } from "./statement.mjs";

const wasm = loadTodosWasm();
assert.equal(import.meta.resolve("@mayotray/todos/wasm/todos.wasm"), todosWasmUrl.href);
assert.deepEqual(wasm, readFileSync(todosWasmUrl));
const module = new WebAssembly.Module(wasm);
assert.deepEqual(WebAssembly.Module.imports(module), []);
assert.deepEqual(WebAssembly.Module.exports(module).map(item => item.name).sort(), [
  "__blood_last_trap_ptr", "__wasm_call_ctors", "blood_alloc", "blood_free", "mayotray_run", "memory",
]);
process.stdout.write(await publish(wasm));
