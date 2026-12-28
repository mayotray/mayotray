import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { searchWasmUrl } from "@mayotray/search";
import { loadSearchWasm } from "@mayotray/search/node";
import { replay } from "./replay.ts";

assert.equal(searchWasmUrl.href, import.meta.resolve("@mayotray/search/wasm/mayotray_search.wasm"));
assert.deepEqual(loadSearchWasm(), readFileSync(searchWasmUrl));
const wasm = new WebAssembly.Module(loadSearchWasm());
assert.deepEqual(WebAssembly.Module.imports(wasm), []);
assert.equal(WebAssembly.Module.exports(wasm).length, 6);
assert.deepEqual(Object.fromEntries(WebAssembly.Module.exports(wasm).map(({ name, kind }) => [name, kind])), {
  __blood_last_trap_ptr: "function", __wasm_call_ctors: "function", blood_alloc: "function",
  blood_free: "function", mayotray_run: "function", memory: "memory",
});
const brain = new WebAssembly.Module(readFileSync("brain.wasm"));
process.stdout.write(await replay(wasm, brain, (stage, ms) => console.error(`${stage}: ${ms.toFixed(1)} ms`)));
