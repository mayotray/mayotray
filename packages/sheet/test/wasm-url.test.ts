import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  createSheetKit, sheetCalcWasmUrl, sheetFinanceWasmUrl, sheetFullWasmUrl, sheetTableWasmUrl, sheetWasmUrl,
} from "@mayotray/sheet";

it.each([
  [sheetWasmUrl, "tier3_full"],
  [sheetCalcWasmUrl, "tier0_calc"],
  [sheetTableWasmUrl, "tier1_table"],
  [sheetFinanceWasmUrl, "tier2_finance"],
] as const)("loads the shipped Wasm from %s", (url, tier) => {
  expect(url).toBeInstanceOf(URL);
  expect(url!.href).toBe(import.meta.resolve(`@mayotray/sheet/wasm/${tier}.wasm`));
  expect(createSheetKit(readFileSync(url!)).info().tier).toBe(tier);
});

it("aliases the full tier as the default", () => {
  expect(sheetWasmUrl).toBe(sheetFullWasmUrl);
});
