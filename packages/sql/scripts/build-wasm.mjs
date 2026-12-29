import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "sql",
  artifacts: { "mayotray_sql.wasm": "mayotray.sql_wasm" },
});
