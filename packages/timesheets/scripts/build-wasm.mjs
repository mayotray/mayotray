import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "timesheets",
  artifacts: { "timesheets.wasm": "mayotray.timesheets_wasm" },
});
