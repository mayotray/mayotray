export * from "./codec.js";
export * from "./graph.js";
export * from "./kit.js";
export * from "./workbook.js";
export { createSheetKit as createSheet } from "./kit.js";

export const sheetCalcWasmUrl = (() => {
  try { return new URL("./wasm/tier0_calc.wasm", import.meta.url); } catch { return undefined; }
})();
export const sheetTableWasmUrl = (() => {
  try { return new URL("./wasm/tier1_table.wasm", import.meta.url); } catch { return undefined; }
})();
export const sheetFinanceWasmUrl = (() => {
  try { return new URL("./wasm/tier2_finance.wasm", import.meta.url); } catch { return undefined; }
})();
export const sheetFullWasmUrl = (() => {
  try { return new URL("./wasm/tier3_full.wasm", import.meta.url); } catch { return undefined; }
})();
export const sheetWasmUrl = sheetFullWasmUrl;
