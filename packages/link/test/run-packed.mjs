import { canonical } from "@mayotray/host";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tableWasmUrl } from "@mayotray/table";
import { calendarWasmUrl } from "@mayotray/calendar";
import { factsWasmUrl } from "@mayotray/facts";
import { linkWasmUrl } from "@mayotray/link";
import { xlsxWasmUrl } from "@mayotray/sheet/xlsx";
import { loadXlsxWasm } from "@mayotray/sheet/xlsx/node";
import { runPressure } from "./pressure.ts";
import { runPublicPackageChecks } from "./packed-public.mjs";
import { runPublicPackageChecks as runBrowserBundle } from "./browser.mjs";

for (const [resolved, url] of [
  [import.meta.resolve("@mayotray/table/wasm/table.wasm"), tableWasmUrl],
  [import.meta.resolve("@mayotray/calendar/wasm/calendar.wasm"), calendarWasmUrl],
  [import.meta.resolve("@mayotray/facts/wasm/facts.wasm"), factsWasmUrl],
  [import.meta.resolve("@mayotray/link/wasm/link.wasm"), linkWasmUrl],
]) {
  assert.equal(resolved, url.href);
}
assert.equal(import.meta.resolve("@mayotray/sheet/wasm/sheet_xlsx.wasm"), xlsxWasmUrl.href);
assert.deepEqual(loadXlsxWasm(), readFileSync(xlsxWasmUrl));
const modules = () => ({
  sheet: readFileSync(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier0_calc.wasm"))),
  xlsx: new WebAssembly.Module(loadXlsxWasm()),
  link: new WebAssembly.Module(readFileSync(linkWasmUrl)),
});
const publicResult = await runPublicPackageChecks(modules());
assert.deepEqual(await runBrowserBundle(modules()), publicResult);
process.stdout.write(`${canonical({
  ...publicResult, bytes: Buffer.from(publicResult.bytes).toString("base64"),
})}\n`);
process.stdout.write(`${canonical(await runPressure())}\n`);
