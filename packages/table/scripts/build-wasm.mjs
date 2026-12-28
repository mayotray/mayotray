import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "table",
  artifacts: { "table.wasm": "mayotray.table_wasm" },
});
