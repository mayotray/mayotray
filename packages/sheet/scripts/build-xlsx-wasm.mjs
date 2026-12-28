import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "sheet",
  artifacts: { "sheet_xlsx.wasm": "mayotray.sheet.xlsx_wasm" },
  entrypoint: "mayotray_sheet_xlsx_run",
  brotli: true,
});
