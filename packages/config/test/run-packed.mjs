import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadLinkWasm } from "@mayotray/link/node";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { configWasmUrl } from "@mayotray/config";
import { loadConfigWasm } from "@mayotray/config/node";
import { runPublication } from "./publication.ts";

const config = loadConfigWasm();
assert.equal(import.meta.resolve("@mayotray/config/wasm/mayotray_config.wasm"), configWasmUrl.href);
assert.deepEqual(config, readFileSync(configWasmUrl));
const module = new WebAssembly.Module(config);
assert.deepEqual(WebAssembly.Module.imports(module), []);
assert.deepEqual(WebAssembly.Module.exports(module).map(item => item.name).sort(), [
  "__blood_last_trap_ptr", "__wasm_call_ctors", "blood_alloc", "blood_free", "mayotray_run", "memory",
]);
process.stdout.write(await runPublication({ config, link: loadLinkWasm(), sheet: loadSheetWasm("tier0_calc") }));
