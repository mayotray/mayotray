import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadLinkWasm } from "@mayotray/link/node";
import { policyWasmUrl } from "@mayotray/policy";
import { loadPolicyWasm } from "@mayotray/policy/node";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { runQuote } from "./quote.ts";

const policy = loadPolicyWasm();
assert.equal(import.meta.resolve("@mayotray/policy/wasm/mayotray_policy.wasm"), policyWasmUrl.href);
assert.deepEqual(policy, readFileSync(policyWasmUrl));
const module = new WebAssembly.Module(policy);
assert.deepEqual(WebAssembly.Module.imports(module), []);
assert.deepEqual(WebAssembly.Module.exports(module).map(item => item.name).sort(), [
  "__blood_last_trap_ptr", "__wasm_call_ctors", "blood_alloc", "blood_free", "mayotray_run", "memory",
]);
process.stdout.write(await runQuote({ policy, link: loadLinkWasm(), sheet: loadSheetWasm("tier0_calc") }));
