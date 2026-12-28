import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadLinkWasm } from "@mayotray/link/node";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { slidesWasmUrl } from "@mayotray/slides";
import { loadSlidesWasm } from "@mayotray/slides/node";
import { slidesPptxWasmUrl } from "@mayotray/slides/pptx";
import { loadSlidesPptxWasm } from "@mayotray/slides/pptx/node";
import { runPublication } from "./publication.ts";

const slides = loadSlidesWasm();
const pptx = loadSlidesPptxWasm();
for (const [name, url, bytes] of [
  ["mayotray_slides", slidesWasmUrl, slides],
  ["mayotray_slides_pptx", slidesPptxWasmUrl, pptx],
]) {
  assert.equal(import.meta.resolve(`@mayotray/slides/wasm/${name}.wasm`), url.href);
  assert.deepEqual(bytes, readFileSync(url));
  const module = new WebAssembly.Module(bytes);
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  assert.deepEqual(WebAssembly.Module.exports(module).map(item => item.name).sort(), [
    "__blood_last_trap_ptr", "__wasm_call_ctors", "blood_alloc", "blood_free", "mayotray_run", "memory",
  ]);
}
process.stdout.write(await runPublication({ slides, pptx, link: loadLinkWasm(), sheet: loadSheetWasm("tier0_calc") }));
