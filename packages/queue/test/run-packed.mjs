import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { queueWasmUrl } from "@mayotray/queue";
import { loadQueueWasm } from "@mayotray/queue/node";
import { replay } from "./replay.ts";

assert.equal(queueWasmUrl.href, import.meta.resolve("@mayotray/queue/wasm/queue.wasm"));
assert.deepEqual(loadQueueWasm(), readFileSync(queueWasmUrl));
const wasm = new WebAssembly.Module(loadQueueWasm());
assert.deepEqual(WebAssembly.Module.imports(wasm), []);
assert.equal(WebAssembly.Module.exports(wasm).length, 6);
assert.deepEqual(Object.fromEntries(WebAssembly.Module.exports(wasm).map(({ name, kind }) => [name, kind])), {
  __blood_last_trap_ptr: "function", __wasm_call_ctors: "function", blood_alloc: "function",
  blood_free: "function", mayotray_run: "function", memory: "memory",
});
const brain = new WebAssembly.Module(readFileSync("brain.wasm"));
process.stdout.write(await replay(new Uint8Array(loadQueueWasm()), brain));
