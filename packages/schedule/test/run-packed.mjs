import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { scheduleWasmUrl } from "@mayotray/schedule";
import { loadScheduleWasm } from "@mayotray/schedule/node";
import { replay } from "./replay.ts";

assert.equal(scheduleWasmUrl.href, import.meta.resolve("@mayotray/schedule/wasm/schedule.wasm"));
assert.deepEqual(loadScheduleWasm(), readFileSync(scheduleWasmUrl));
const wasm = new WebAssembly.Module(loadScheduleWasm());
assert.deepEqual(WebAssembly.Module.imports(wasm), []);
assert.equal(WebAssembly.Module.exports(wasm).length, 6);
assert.deepEqual(Object.fromEntries(WebAssembly.Module.exports(wasm).map(({ name, kind }) => [name, kind])), {
  __blood_last_trap_ptr: "function", __wasm_call_ctors: "function", blood_alloc: "function",
  blood_free: "function", mayotray_run: "function", memory: "memory",
});
const brain = new WebAssembly.Module(readFileSync("brain.wasm"));
process.stdout.write(await replay(new Uint8Array(loadScheduleWasm()), brain));
